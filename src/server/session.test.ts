import { describe, expect, it } from "vitest";
import { isAllowedOrigin, localSessionToken, parseCookie, validateProtectedRequest } from "./session.js";

describe("local session boundary", () => {
  it("rejects requests without both cookie and CSRF proof", () => {
    expect(validateProtectedRequest({})).toBe(false);
    expect(validateProtectedRequest({ csrfHeader: localSessionToken })).toBe(false);
    expect(validateProtectedRequest({ cookieHeader: `maverick_session=${localSessionToken}` })).toBe(false);
  });

  it("rejects an untrusted browser origin even with copied credentials", () => {
    expect(
      validateProtectedRequest({
        cookieHeader: `maverick_session=${localSessionToken}`,
        csrfHeader: localSessionToken,
        origin: "https://attacker.example"
      })
    ).toBe(false);
  });

  it("accepts the same-origin session with matching CSRF proof", () => {
    expect(
      validateProtectedRequest({
        cookieHeader: `other=1; maverick_session=${localSessionToken}`,
        csrfHeader: localSessionToken,
        origin: "http://localhost:5173"
      })
    ).toBe(true);
  });

  it("parses the exact cookie name and keeps the origin allowlist narrow", () => {
    expect(parseCookie("maverick_session_extra=no; maverick_session=yes", "maverick_session")).toBe("yes");
    expect(isAllowedOrigin("https://attacker.example")).toBe(false);
  });

  it("accepts the legacy session cookie during migration", () => {
    expect(
      validateProtectedRequest({
        cookieHeader: `agentware_session=${localSessionToken}`,
        csrfHeader: localSessionToken,
        origin: "http://localhost:5173"
      })
    ).toBe(true);
  });
});
