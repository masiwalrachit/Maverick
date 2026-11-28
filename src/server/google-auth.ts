import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import {
  consumeOAuthSession,
  createOAuthSession,
  getEncryptedCredential,
  saveEncryptedCredential
} from "./db.js";
import { sha256 } from "./hash.js";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events"
] as const;

const googleTokenSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive(),
    scope: z.string(),
    tokenType: z.literal("Bearer")
  })
  .strict();

export type GoogleTokens = z.infer<typeof googleTokenSchema>;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive(),
  scope: z.string().optional(),
  token_type: z.string()
});

function base64Url(value: Buffer): string {
  return value.toString("base64url");
}

function loadOrCreateVaultKey(): Buffer {
  const keyPath = resolve(process.env.GOOGLE_TOKEN_KEY_PATH ?? "./data/google-token.key");
  try {
    const key = readFileSync(keyPath);
    if (key.length !== 32) throw new Error("Google token vault key must be exactly 32 bytes");
    return key;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  mkdirSync(dirname(keyPath), { recursive: true });
  const key = randomBytes(32);
  let handle: number | undefined;
  try {
    handle = openSync(keyPath, "wx", 0o600);
    writeFileSync(handle, key);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      const existing = readFileSync(keyPath);
      if (existing.length !== 32) throw new Error("Google token vault key must be exactly 32 bytes");
      return existing;
    }
    throw error;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
  return key;
}

export class GoogleTokenVault {
  constructor(private readonly key = loadOrCreateVaultKey()) {}

  save(tokens: GoogleTokens): void {
    const parsed = googleTokenSchema.parse(tokens);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from("agentware:google:oauth:v1"));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(parsed), "utf8"), cipher.final()]);
    saveEncryptedCredential("google", {
      ciphertext: ciphertext.toString("base64"),
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64")
    });
  }

  load(): GoogleTokens | null {
    const record = getEncryptedCredential("google");
    if (!record) return null;
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(record.iv, "base64"));
    decipher.setAAD(Buffer.from("agentware:google:oauth:v1"));
    decipher.setAuthTag(Buffer.from(record.authTag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final()
    ]).toString("utf8");
    return googleTokenSchema.parse(JSON.parse(plaintext));
  }
}

function googleConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required");
  return {
    clientId,
    clientSecret,
    redirectUri: process.env.GOOGLE_REDIRECT_URI ?? "http://127.0.0.1:8787/api/google/oauth/callback"
  };
}

export class GoogleAuthService {
  constructor(private readonly vault = new GoogleTokenVault()) {}

  createAuthorizationUrl(): string {
    const config = googleConfig();
    const state = base64Url(randomBytes(32));
    const codeVerifier = base64Url(randomBytes(48));
    const codeChallenge = Buffer.from(sha256(codeVerifier), "hex").toString("base64url");
    createOAuthSession(sha256(state), codeVerifier);
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: GOOGLE_SCOPES.join(" "),
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: "consent",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256"
    }).toString();
    return url.toString();
  }

  async exchangeCallback(code: string, state: string): Promise<void> {
    const codeVerifier = consumeOAuthSession(sha256(state));
    if (!codeVerifier) throw new Error("OAuth state is invalid, expired, or already used");
    const config = googleConfig();
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: "authorization_code",
        code_verifier: codeVerifier
      })
    });
    const raw = (await response.json()) as unknown;
    if (!response.ok) throw new Error(`Google OAuth token exchange failed with HTTP ${response.status}`);
    const token = tokenResponseSchema.parse(raw);
    const existing = this.vault.load();
    const refreshToken = token.refresh_token ?? existing?.refreshToken;
    if (!refreshToken) throw new Error("Google did not return a refresh token; revoke access and authorize again");
    this.vault.save({
      accessToken: token.access_token,
      refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000,
      scope: token.scope ?? GOOGLE_SCOPES.join(" "),
      tokenType: "Bearer"
    });
  }

  status(): { connected: boolean; scopes: string[]; expiresAt: number | null } {
    const tokens = this.vault.load();
    return tokens
      ? { connected: true, scopes: tokens.scope.split(" ").filter(Boolean), expiresAt: tokens.expiresAt }
      : { connected: false, scopes: [], expiresAt: null };
  }

  private async accessToken(forceRefresh = false): Promise<string> {
    const tokens = this.vault.load();
    if (!tokens) throw new Error("Google is not connected. Complete OAuth first.");
    if (!forceRefresh && tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
    const config = googleConfig();
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: tokens.refreshToken,
        grant_type: "refresh_token"
      })
    });
    const raw = (await response.json()) as unknown;
    if (!response.ok) throw new Error(`Google OAuth refresh failed with HTTP ${response.status}`);
    const refreshed = tokenResponseSchema.parse(raw);
    this.vault.save({
      accessToken: refreshed.access_token,
      refreshToken: tokens.refreshToken,
      expiresAt: Date.now() + refreshed.expires_in * 1000,
      scope: refreshed.scope ?? tokens.scope,
      tokenType: "Bearer"
    });
    return refreshed.access_token;
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const execute = async (forceRefresh: boolean) => {
      const accessToken = await this.accessToken(forceRefresh);
      return fetch(url, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init.headers).entries()), authorization: `Bearer ${accessToken}` }
      });
    };
    let response = await execute(false);
    if (response.status === 401) response = await execute(true);
    const method = (init.method ?? "GET").toUpperCase();
    if (["GET", "HEAD"].includes(method)) {
      for (let attempt = 1; attempt <= 2 && [429, 502, 503, 504].includes(response.status); attempt += 1) {
        const retryAfterSeconds = Number(response.headers.get("retry-after"));
        const delayMs = Number.isFinite(retryAfterSeconds)
          ? Math.min(Math.max(retryAfterSeconds * 1000, 0), 2_000)
          : 100 * 2 ** (attempt - 1);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          if (init.signal) {
            init.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new DOMException("Request cancelled", "AbortError"));
              },
              { once: true }
            );
          }
        });
        response = await execute(false);
      }
    }
    return response;
  }
}
