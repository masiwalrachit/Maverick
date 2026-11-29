import { randomBytes, timingSafeEqual } from "node:crypto";

export const localSessionToken = randomBytes(32).toString("hex");

const configuredOrigin = process.env.APP_ORIGIN ?? "http://localhost:5173";
const allowedOrigins = new Set([
  configuredOrigin,
  "http://127.0.0.1:5173",
  "http://localhost:8787",
  "http://127.0.0.1:8787"
]);

function constantTimeEqual(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return undefined;
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  return !origin || allowedOrigins.has(origin);
}

export function validateProtectedRequest(input: {
  cookieHeader?: string;
  csrfHeader?: string;
  origin?: string;
}): boolean {
  const cookieToken =
    parseCookie(input.cookieHeader, "maverick_session") ?? parseCookie(input.cookieHeader, "agentware_session");
  return (
    isAllowedOrigin(input.origin) &&
    constantTimeEqual(cookieToken, localSessionToken) &&
    constantTimeEqual(input.csrfHeader, localSessionToken)
  );
}

export function sessionCookie(): string {
  return `maverick_session=${encodeURIComponent(localSessionToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=14400`;
}
