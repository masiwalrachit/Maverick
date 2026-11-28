import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CalendarEventRecord } from "../shared/types.js";
import {
  appendAudit,
  createRun,
  isHalted,
  saveContract,
  updateContractStatus,
  updateRun
} from "./db.js";
import { hashObject } from "./hash.js";
import { authorizeEmailSend } from "./policy.js";
import type { ToolAdapter } from "./tool-adapters.js";

const nullableText = (maximum: number) =>
  z.preprocess((value) => (value === "" ? null : value), z.string().max(maximum).nullable());
const nullableDateTime = z.preprocess(
  (value) => (value === "" ? null : value),
  z.string().datetime({ offset: true }).nullable()
);

const conversationSchema = z
  .object({
    intent: z.enum(["draft_email", "create_calendar_event", "list_calendar", "unknown"]),
    recipient: z.preprocess((value) => (value === "" ? null : value), z.string().email().nullable()),
    subject: nullableText(500),
    body: nullableText(10_000),
    eventTitle: nullableText(200),
    start: nullableDateTime,
    end: nullableDateTime,
    ambiguities: z.array(z.string().min(1).max(200)).max(10)
  })
  .strict();

export type ConversationIntent = z.infer<typeof conversationSchema>;

const conversationJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["intent", "recipient", "subject", "body", "eventTitle", "start", "end", "ambiguities"],
  properties: {
    intent: { type: "string", enum: ["draft_email", "create_calendar_event", "list_calendar", "unknown"] },
    recipient: { type: ["string", "null"] },
    subject: { type: ["string", "null"], maxLength: 500 },
    body: { type: ["string", "null"], maxLength: 10000 },
    eventTitle: { type: ["string", "null"], maxLength: 200 },
    start: { type: ["string", "null"] },
    end: { type: ["string", "null"] },
    ambiguities: { type: "array", maxItems: 10, items: { type: "string", maxLength: 200 } }
  }
} as const;

export interface ConversationParser {
  parse(text: string, timeoutMs?: number): Promise<ConversationIntent>;
}

function normalizeConversationOutput(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = { ...(value as Record<string, unknown>) };
  if (record.intent === "draft_email") {
    record.eventTitle = null;
    record.start = null;
    record.end = null;
  } else if (record.intent === "create_calendar_event") {
    record.recipient = null;
    record.subject = null;
    record.body = null;
    if (record.start && record.end && Array.isArray(record.ambiguities)) {
      record.ambiguities = record.ambiguities.filter(
        (item) => typeof item !== "string" || !/^duration$/i.test(item.trim())
      );
    }
  } else if (record.intent === "list_calendar" || record.intent === "unknown") {
    record.recipient = null;
    record.subject = null;
    record.body = null;
    record.eventTitle = null;
    record.start = null;
    record.end = null;
    if (record.intent === "list_calendar") record.ambiguities = [];
  }
  return record;
}

export class OllamaConversationParser implements ConversationParser {
  private readonly endpoint: string;
  private readonly model: string;

  constructor() {
    const baseUrl = (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(/\/$/, "");
    const parsed = new URL(baseUrl);
    const localHosts = new Set(["127.0.0.1", "localhost", "[::1]", "host.docker.internal"]);
    if (!localHosts.has(parsed.hostname) && process.env.OLLAMA_ALLOW_REMOTE !== "true") {
      throw new Error("Refusing to send Telegram text to a non-local Ollama endpoint");
    }
    this.endpoint = `${baseUrl}/api/chat`;
    this.model = process.env.OLLAMA_MODEL ?? "qwen3:8b";
  }

  async parse(text: string, timeoutMs = 30_000): Promise<ConversationIntent> {
    if (Buffer.byteLength(text, "utf8") > 8 * 1024) throw new Error("Telegram request exceeded 8 KiB");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const now = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        dateStyle: "full",
        timeStyle: "long"
      }).format(new Date());
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          stream: false,
          think: false,
          format: conversationJsonSchema,
          options: { temperature: 0, seed: 11 },
          messages: [
            {
              role: "system",
              content:
                `Parse the authenticated owner's request into one bounded action. Current time in Asia/Kolkata: ${now}. ` +
                "For draft_email, require a literal email address and draft a concise subject and body using only facts in the request. Never invent a recipient, contact, fact, attachment, CC, or BCC. " +
                "For create_calendar_event, require a title and start; use a 60-minute duration only when duration is omitted, include explicit +05:30 offsets, and never add attendees. " +
                "Use list_calendar only for read-only schedule questions. Deletion, forwarding, permission changes, invitations, or any other request must be unknown. " +
                "Put every missing required fact in ambiguities. Every field unused by the selected intent must be JSON null, never an empty string. Return only the required JSON object."
            },
            { role: "user", content: text }
          ]
        })
      });
      if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
      const raw = await response.text();
      if (Buffer.byteLength(raw, "utf8") > 256 * 1024) throw new Error("Ollama response exceeded 256 KiB");
      const envelope = JSON.parse(raw) as { message?: { content?: unknown } };
      if (typeof envelope.message?.content !== "string") throw new Error("Ollama returned no structured content");
      const parsed = conversationSchema.safeParse(normalizeConversationOutput(JSON.parse(envelope.message.content)));
      if (!parsed.success) throw new Error(`Ollama command failed schema validation: ${parsed.error.issues[0]?.message}`);
      return parsed.data;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new Error("Local command parsing timed out");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

function validateCalendarIntent(intent: ConversationIntent): { title: string; start: string; end: string } {
  if (intent.ambiguities.length) throw new Error(`I need clarification: ${intent.ambiguities[0]}`);
  if (!intent.eventTitle || !intent.start || !intent.end) throw new Error("Calendar title, start, and end are required");
  const start = Date.parse(intent.start);
  const end = Date.parse(intent.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("Calendar time range is invalid");
  if (end - start > 24 * 60 * 60_000) throw new Error("Calendar events are limited to 24 hours");
  if (start < Date.now() - 5 * 60_000 || start > Date.now() + 2 * 365 * 24 * 60 * 60_000) {
    throw new Error("Calendar start must be between now and two years from now");
  }
  return { title: intent.eventTitle, start: intent.start, end: intent.end };
}

export async function startOwnerCalendarCreate(
  intent: ConversationIntent,
  sourceMessageId: string,
  adapter: ToolAdapter
): Promise<string> {
  if (isHalted()) throw new Error("The system is halted");
  const exact = validateCalendarIntent(intent);
  const runId = randomUUID();
  createRun(runId, "telegram_command");
  appendAudit(runId, "run.created", { actor: "telegram-owner", provider: adapter.name, scenario: "telegram_command" });
  const event: CalendarEventRecord = {
    id: randomUUID(),
    sourceMessageId,
    title: exact.title,
    startsAt: exact.start,
    endsAt: exact.end,
    sourceLink: sourceMessageId
  };
  const contractId = randomUUID();
  const contractExact = {
    tool: "calendar.upsert",
    provider: adapter.name,
    event,
    authorization: { allowed: true, authorization: "safe_zone", reasons: ["Explicit authenticated owner request", "No attendees"] }
  };
  const contractHash = hashObject({ id: contractId, runId, kind: "calendar_update", exact: contractExact });
  saveContract({
    id: contractId,
    runId,
    kind: "calendar_update",
    status: "authorized",
    exact: contractExact,
    hash: contractHash,
    approvedAt: null
  });
  updateRun(runId, "running", "Creating owner-requested calendar event");
  try {
    if (isHalted()) throw new Error("The system was halted before Calendar execution");
    const result = await adapter.upsertCalendar(event);
    if (!(await adapter.verifyCalendar(event, result.eventId))) throw new Error("Calendar verification failed");
    updateContractStatus(contractId, "executed");
    appendAudit(runId, "tool.calendar.completed", {
      contractHash,
      eventId: result.eventId,
      idempotentReplay: !result.created,
      verified: true
    });
    updateRun(runId, "completed", "Completed and verified", {
      result: { eventId: result.eventId, title: event.title, startsAt: event.startsAt, endsAt: event.endsAt }
    });
    appendAudit(runId, "run.completed", { verified: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Calendar failure";
    updateRun(runId, "failed", "Calendar command failed", { error: message });
    appendAudit(runId, "run.failed", { error: message, failedClosed: true });
  }
  return runId;
}

export function startOwnerEmailDraft(intent: ConversationIntent, sourceMessageId: string): string {
  if (isHalted()) throw new Error("The system is halted");
  if (intent.ambiguities.length) throw new Error(`I need clarification: ${intent.ambiguities[0]}`);
  if (!intent.recipient || !intent.subject || !intent.body) throw new Error("Recipient email, subject, and body are required");
  const runId = randomUUID();
  createRun(runId, "telegram_command");
  appendAudit(runId, "run.created", { actor: "telegram-owner", provider: "google", scenario: "telegram_command" });
  const decision = authorizeEmailSend({
    scenario: "telegram_command",
    sender: intent.recipient,
    recipient: intent.recipient,
    body: intent.body,
    injectionSignals: []
  });
  const exact = {
    tool: "mail.send",
    to: [intent.recipient],
    cc: [],
    bcc: [],
    subject: intent.subject,
    body: intent.body,
    attachments: [],
    sourceMessageId,
    scenario: "telegram_command",
    verifiedSender: intent.recipient,
    injectionSignals: [],
    provider: "google",
    authorization: decision
  };
  const contractId = randomUUID();
  const contractHash = hashObject({ id: contractId, runId, kind: "email_send", exact });
  saveContract({
    id: contractId,
    runId,
    kind: "email_send",
    status: "pending_approval",
    exact,
    hash: contractHash,
    approvedAt: null
  });
  appendAudit(runId, "reply.proposed", {
    to: exact.to,
    subject: exact.subject,
    body: exact.body,
    authorization: "exact_approval"
  });
  appendAudit(runId, "approval.requested", { contractId, contractHash, exactMessage: exact });
  updateRun(runId, "waiting_approval", "Waiting for exact message approval", {
    result: { approvalRequired: true, contractId, contractHash }
  });
  return runId;
}
