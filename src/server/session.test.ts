import { describe, expect, it } from "vitest";
import { isAllowedOrigin, localSessionToken, parseCookie, validateProtectedRequest } from "./session.js";

describe("local session boundary", () => {
  it("rejects requests without both cookie and CSRF proof", () => {
    expect(validateProtectedRequest({})).toBe(false);
    expect(validateProtectedRequest({ csrfHeader: localSessionToken })).toBe(false);
    expect(validateProtectedRequest({ cookieHeader: `agentware_session=${localSessionToken}` })).toBe(false);
  });

  it("rejects an untrusted browser origin even with copied credentials", () => {
    expect(
      validateProtectedRequest({
        cookieHeader: `agentware_session=${localSessionToken}`,
        csrfHeader: localSessionToken,
        origin: "https://attacker.example"
      })
    ).toBe(false);
  });

  it("accepts the same-origin session with matching CSRF proof", () => {
    expect(
      validateProtectedRequest({
        cookieHeader: `other=1; agentware_session=${localSessionToken}`,
        csrfHeader: localSessionToken,
        origin: "http://localhost:5173"
      })
    ).toBe(true);
  });

  it("parses the exact cookie name and keeps the origin allowlist narrow", () => {
    expect(parseCookie("agentware_session_extra=no; agentware_session=yes", "agentware_session")).toBe("yes");
    expect(isAllowedOrigin("https://attacker.example")).toBe(false);
  });
});
