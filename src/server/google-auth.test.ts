import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEncryptedCredential, resetJudgeDataForTests } from "./db.js";
import { GOOGLE_SCOPES, GoogleAuthService, GoogleTokenVault } from "./google-auth.js";

describe("Google OAuth and encrypted token vault", () => {
  beforeEach(() => {
    resetJudgeDataForTests();
    vi.stubEnv("GOOGLE_CLIENT_ID", "client-id.apps.googleusercontent.com");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv("GOOGLE_REDIRECT_URI", "http://127.0.0.1:8787/api/google/oauth/callback");
  });

  it("stores OAuth tokens encrypted rather than as database plaintext", () => {
    const vault = new GoogleTokenVault(Buffer.alloc(32, 7));
    vault.save({
      accessToken: "access-secret-value",
      refreshToken: "refresh-secret-value",
      expiresAt: Date.now() + 60_000,
      scope: GOOGLE_SCOPES.join(" "),
      tokenType: "Bearer"
    });
    const stored = getEncryptedCredential("google");
    expect(stored?.ciphertext).not.toContain("access-secret-value");
    expect(stored?.ciphertext).not.toContain("refresh-secret-value");
    expect(vault.load()).toMatchObject({ accessToken: "access-secret-value", refreshToken: "refresh-secret-value" });
  });

  it("uses PKCE and consumes OAuth state exactly once", async () => {
    const vault = new GoogleTokenVault(Buffer.alloc(32, 9));
    const service = new GoogleAuthService(vault);
    const authorizationUrl = new URL(service.createAuthorizationUrl());
    expect(authorizationUrl.origin).toBe("https://accounts.google.com");
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("access_type")).toBe("offline");
    expect(authorizationUrl.searchParams.get("scope")?.split(" ")).toEqual([...GOOGLE_SCOPES]);
    const state = authorizationUrl.searchParams.get("state")!;

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: "access-token",
            refresh_token: "refresh-token",
            expires_in: 3600,
            scope: GOOGLE_SCOPES.join(" "),
            token_type: "Bearer"
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
    );
    await service.exchangeCallback("authorization-code", state);
    expect(service.status().connected).toBe(true);
    await expect(service.exchangeCallback("authorization-code", state)).rejects.toThrow("invalid, expired, or already used");
    vi.unstubAllGlobals();
  });
});
