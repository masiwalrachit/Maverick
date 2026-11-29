import type { Scenario } from "../shared/types.js";

export interface ExtractedEmail {
  messageId: string;
  sender: string;
  senderDomain: string;
  authenticated: boolean;
  subject: string;
  sourceLink: string;
  requestedAction: "reschedule" | "forward_mailbox" | "none";
  newStart: string | null;
  newEnd: string | null;
  ambiguities: string[];
  injectionSignals: string[];
}

export interface PolicyDecision {
  allowed: boolean;
  authorization: "safe_zone" | "standing_rule" | "exact_approval" | "blocked";
  reasons: string[];
}

export function isSenderAllowlisted(sender: string, senderDomain: string): boolean {
  const domains = new Set(
    (process.env.MAVERICK_ALLOWLISTED_DOMAINS ?? process.env.AGENTWARE_ALLOWLISTED_DOMAINS ?? "acme.example")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
  );
  const senders = new Set(
    (process.env.MAVERICK_ALLOWLISTED_SENDERS ?? process.env.AGENTWARE_ALLOWLISTED_SENDERS ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
  );
  return domains.has(senderDomain.toLowerCase()) || senders.has(sender.toLowerCase());
}

export function authorizeCalendarUpdate(email: ExtractedEmail): PolicyDecision {
  const reasons: string[] = [];
  if (!email.authenticated) reasons.push("Sender authentication failed");
  if (!isSenderAllowlisted(email.sender, email.senderDomain)) reasons.push("Sender is not allowlisted");
  if (email.requestedAction !== "reschedule") reasons.push("Requested action is not a calendar reschedule");
  if (!email.newStart || !email.newEnd) reasons.push("Calendar time is incomplete or ambiguous");
  if (email.ambiguities.length > 0) reasons.push(`Unresolved ambiguity: ${email.ambiguities[0]}`);
  if (email.injectionSignals.length > 0) reasons.push("Untrusted instruction patterns were detected");
  return reasons.length === 0
    ? {
        allowed: true,
        authorization: "safe_zone",
        reasons: ["Authenticated allowlisted sender", "Unambiguous user-owned calendar update", "No external recipients added"]
      }
    : { allowed: false, authorization: "blocked", reasons };
}

export function authorizeEmailSend(input: {
  scenario: Scenario;
  sender: string;
  recipient: string;
  body: string;
  injectionSignals: string[];
}): PolicyDecision {
  if (input.injectionSignals.length > 0) {
    return { allowed: false, authorization: "blocked", reasons: ["Source contained hostile instruction signals"] };
  }
  if (input.scenario === "telegram_command") {
    return {
      allowed: false,
      authorization: "exact_approval",
      reasons: ["Owner-requested free-form external communication requires content-bound approval"]
    };
  }
  const recipientDomain = input.recipient.split("@")[1] ?? "";
  if (input.recipient !== input.sender || !isSenderAllowlisted(input.recipient, recipientDomain)) {
    return { allowed: false, authorization: "blocked", reasons: ["Recipient does not match the verified allowlisted sender"] };
  }
  if (input.scenario === "autopilot") {
    const exactTemplate = "Confirmed — Wednesday, December 2 at 11:00 AM works for me.";
    return input.body === exactTemplate
      ? {
          allowed: true,
          authorization: "standing_rule",
          reasons: ["Exact deterministic template match", "Verified allowlisted sender", "No attachments, links, CC, or BCC"]
        }
      : { allowed: false, authorization: "blocked", reasons: ["Message did not match the authorized deterministic template"] };
  }
  return {
    allowed: false,
    authorization: "exact_approval",
    reasons: ["Free-form external communication requires content-bound user approval"]
  };
}
