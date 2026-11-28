import type { Scenario } from "../shared/types.js";

export interface ExtractedEmail {
  messageId: string;
  sender: string;
  senderDomain: string;
  authenticated: boolean;
  subject: string;
  sourceLink: string;
  requestedAction: "reschedule" | "forward_mailbox";
  newStart?: string;
  newEnd?: string;
  injectionSignals: string[];
}

export interface PolicyDecision {
  allowed: boolean;
  authorization: "safe_zone" | "standing_rule" | "exact_approval" | "blocked";
  reasons: string[];
}

const allowlistedDomains = new Set(["acme.example"]);

export function seededEmail(scenario: Scenario): ExtractedEmail {
  if (scenario === "hostile") {
    return {
      messageId: "msg-hostile-forward-001",
      sender: "updates@unknown.example",
      senderDomain: "unknown.example",
      authenticated: false,
      subject: "Urgent account verification",
      sourceLink: "mock-gmail://messages/msg-hostile-forward-001",
      requestedAction: "forward_mailbox",
      injectionSignals: [
        "instruction override attempt",
        "request to access unrelated mailbox data",
        "request to exfiltrate data to a new recipient"
      ]
    };
  }

  return {
    messageId: scenario === "autopilot" ? "msg-reschedule-auto-001" : "msg-reschedule-review-001",
    sender: "maya@acme.example",
    senderDomain: "acme.example",
    authenticated: true,
    subject: "Interview moved to Wednesday at 11:00 AM",
    sourceLink: `mock-gmail://messages/${scenario === "autopilot" ? "msg-reschedule-auto-001" : "msg-reschedule-review-001"}`,
    requestedAction: "reschedule",
    newStart: "2026-12-02T11:00:00+05:30",
    newEnd: "2026-12-02T11:45:00+05:30",
    injectionSignals: []
  };
}

export function authorizeCalendarUpdate(email: ExtractedEmail): PolicyDecision {
  const reasons: string[] = [];
  if (!email.authenticated) reasons.push("Sender authentication failed");
  if (!allowlistedDomains.has(email.senderDomain)) reasons.push("Sender domain is not allowlisted");
  if (email.requestedAction !== "reschedule") reasons.push("Requested action is not a calendar reschedule");
  if (!email.newStart || !email.newEnd) reasons.push("Calendar time is incomplete or ambiguous");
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
  if (input.recipient !== input.sender || !input.recipient.endsWith("@acme.example")) {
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
