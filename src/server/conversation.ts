import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CalendarEventRecord } from "../shared/types.js";
import {
  appendAudit,
  createRun,
  getContract,
  getRun,
  isHalted,
  saveContract,
  updateContractStatus,
  updateRun
} from "./db.js";
import { hashObject } from "./hash.js";
import { authorizeEmailSend } from "./policy.js";
import type { ToolAdapter } from "./tool-adapters.js";
import type { GoogleWorkspaceAdapter } from "./google-workspace.js";
import { getRunCancellationSignal, registerRunCancellation, releaseRunCancellation } from "./run-cancellation.js";

const nullableText = (maximum: number) =>
  z.preprocess((value) => (value === "" ? null : value), z.string().max(maximum).nullable());
const nullableDateTime = z.preprocess(
  (value) => (value === "" ? null : value),
  z.string().datetime({ offset: true }).nullable()
);

const conversationSchema = z
  .object({
    intent: z.enum(["draft_email", "create_calendar_event", "reschedule_calendar_event", "list_calendar", "unknown"]),
    recipient: z.preprocess((value) => (value === "" ? null : value), z.string().email().nullable()),
    subject: nullableText(500),
    body: nullableText(10_000),
    eventTitle: nullableText(200),
    start: nullableDateTime,
    end: nullableDateTime,
    targetDateExplicit: z.boolean(),
    ambiguities: z.array(z.string().min(1).max(200)).max(10)
  })
  .strict();

export type ConversationIntent = z.infer<typeof conversationSchema>;

const conversationJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["intent", "recipient", "subject", "body", "eventTitle", "start", "end", "targetDateExplicit", "ambiguities"],
  properties: {
    intent: { type: "string", enum: ["draft_email", "create_calendar_event", "reschedule_calendar_event", "list_calendar", "unknown"] },
    recipient: { type: ["string", "null"] },
    subject: { type: ["string", "null"], maxLength: 500 },
    body: { type: ["string", "null"], maxLength: 10000 },
    eventTitle: { type: ["string", "null"], maxLength: 200 },
    start: { type: ["string", "null"] },
    end: { type: ["string", "null"] },
    targetDateExplicit: { type: "boolean" },
    ambiguities: { type: "array", maxItems: 10, items: { type: "string", maxLength: 200 } }
  }
} as const;

export interface ConversationParser {
  parse(text: string, timeoutMs?: number): Promise<ConversationIntent>;
}

export function hasExplicitDateReference(text: string): boolean {
  const normalized = text.toLowerCase();
  const relativeOrWeekday =
    /\b(today|tomorrow|tonight|day after tomorrow|(?:next|this)\s+(?:week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/;
  const monthThenDay =
    /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/;
  const dayThenMonth =
    /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{4})?\b/;
  const numericDate = /\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\b/;
  return relativeOrWeekday.test(normalized) || monthThenDay.test(normalized) || dayThenMonth.test(normalized) || numericDate.test(normalized);
}

function normalizeConversationOutput(value: unknown, sourceText: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = { ...(value as Record<string, unknown>) };
  if (record.intent === "draft_email") {
    record.eventTitle = null;
    record.start = null;
    record.end = null;
    record.targetDateExplicit = false;
  } else if (record.intent === "create_calendar_event" || record.intent === "reschedule_calendar_event") {
    record.recipient = null;
    record.subject = null;
    record.body = null;
    if (record.intent === "reschedule_calendar_event") record.targetDateExplicit = hasExplicitDateReference(sourceText);
    if (record.start && Array.isArray(record.ambiguities)) {
      record.ambiguities = record.ambiguities.filter(
        (item) =>
          typeof item !== "string" ||
          (!/^duration$/i.test(item.trim()) &&
            !(record.intent === "reschedule_calendar_event" && record.targetDateExplicit === true && /^target date$/i.test(item.trim())))
      );
    }
    if (record.intent === "reschedule_calendar_event" && record.targetDateExplicit !== true && Array.isArray(record.ambiguities)) {
      if (!record.ambiguities.some((item) => typeof item === "string" && /target date/i.test(item))) {
        record.ambiguities = [...record.ambiguities, "target date is missing"];
      }
    }
  } else if (record.intent === "list_calendar" || record.intent === "unknown") {
    record.recipient = null;
    record.subject = null;
    record.body = null;
    record.eventTitle = null;
    record.start = null;
    record.end = null;
    record.targetDateExplicit = false;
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
                "For reschedule_calendar_event, extract the existing event title and the explicit target date and start time. Set targetDateExplicit true only when the user wrote a calendar date or relative date such as today, tomorrow, Monday, or next week; otherwise it must be false and target date is ambiguous. Set end only when a new duration or end time is explicit; otherwise use null so existing duration is preserved. Never guess a missing target date. " +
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
      const parsed = conversationSchema.safeParse(normalizeConversationOutput(JSON.parse(envelope.message.content), text));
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
  registerRunCancellation(runId);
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
    const signal = getRunCancellationSignal(runId);
    const result = await adapter.upsertCalendar(event, signal);
    if (!(await adapter.verifyCalendar(event, result.eventId, signal))) throw new Error("Calendar verification failed");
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
    if (isHalted() || (error instanceof Error && error.name === "AbortError")) {
      updateRun(runId, "cancelled", "Cancelled by global kill switch");
      appendAudit(runId, "run.cancelled", { reason: "Global kill switch interrupted Calendar creation" });
      releaseRunCancellation(runId);
      return runId;
    }
    const message = error instanceof Error ? error.message : "Unknown Calendar failure";
    updateRun(runId, "failed", "Calendar command failed", { error: message });
    appendAudit(runId, "run.failed", { error: message, failedClosed: true });
  }
  releaseRunCancellation(runId);
  return runId;
}

export function startOwnerEmailDraft(intent: ConversationIntent, sourceMessageId: string): string {
  if (isHalted()) throw new Error("The system is halted");
  if (intent.ambiguities.length) throw new Error(`I need clarification: ${intent.ambiguities[0]}`);
  if (!intent.recipient || !intent.subject || !intent.body) throw new Error("Recipient email, subject, and body are required");
  const runId = randomUUID();
  registerRunCancellation(runId);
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

const calendarRescheduleContractSchema = z
  .object({
    tool: z.literal("calendar.reschedule"),
    provider: z.literal("google"),
    eventId: z.string().min(1),
    title: z.string().min(1).max(200),
    sourceMessageId: z.string().min(1),
    before: z.object({ etag: z.string().min(1), startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }) }).strict(),
    after: z.object({ startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }) }).strict(),
    authorization: z.object({ allowed: z.literal(false), authorization: z.literal("exact_approval"), reasons: z.array(z.string()) }).strict()
  })
  .strict();

function sameInstant(left: string, right: string): boolean {
  return Date.parse(left) === Date.parse(right);
}

export async function startOwnerCalendarReschedule(
  intent: ConversationIntent,
  sourceMessageId: string,
  adapter: GoogleWorkspaceAdapter
): Promise<string> {
  if (isHalted()) throw new Error("The system is halted");
  if (intent.ambiguities.length) throw new Error(`I need clarification: ${intent.ambiguities[0]}`);
  if (!intent.targetDateExplicit) throw new Error("I need clarification: target date is missing");
  if (!intent.eventTitle || !intent.start) throw new Error("Existing event title and explicit target date/time are required");
  const matches = await adapter.findUpcomingCalendarEvents(intent.eventTitle, 20);
  if (matches.length === 0) throw new Error(`No upcoming event matched “${intent.eventTitle}”. Nothing changed.`);
  if (matches.length > 1) {
    const choices = matches.slice(0, 5).map((event) => `${event.title} at ${event.startsAt}`).join("; ");
    throw new Error(`Multiple events matched. Be more specific: ${choices}`);
  }
  const existing = matches[0];
  const newStartMs = Date.parse(intent.start);
  const existingDuration = Date.parse(existing.endsAt) - Date.parse(existing.startsAt);
  const newEnd = intent.end ?? new Date(newStartMs + existingDuration).toISOString();
  const newEndMs = Date.parse(newEnd);
  if (!Number.isFinite(newStartMs) || !Number.isFinite(newEndMs) || newEndMs <= newStartMs) {
    throw new Error("Proposed Calendar time range is invalid");
  }
  if (newEndMs - newStartMs > 24 * 60 * 60_000) throw new Error("Calendar events are limited to 24 hours");
  if (newStartMs < Date.now() - 5 * 60_000 || newStartMs > Date.now() + 2 * 365 * 24 * 60 * 60_000) {
    throw new Error("Calendar start must be between now and two years from now");
  }

  const runId = randomUUID();
  registerRunCancellation(runId);
  createRun(runId, "telegram_command");
  appendAudit(runId, "run.created", { actor: "telegram-owner", provider: "google", scenario: "telegram_command" });
  appendAudit(runId, "calendar.match", {
    query: intent.eventTitle,
    matchCount: 1,
    eventId: existing.id,
    title: existing.title
  });
  const contractId = randomUUID();
  const exact = {
    tool: "calendar.reschedule" as const,
    provider: "google" as const,
    eventId: existing.id,
    title: existing.title,
    sourceMessageId,
    before: { etag: existing.etag, startsAt: existing.startsAt, endsAt: existing.endsAt },
    after: { startsAt: intent.start, endsAt: newEnd },
    authorization: {
      allowed: false as const,
      authorization: "exact_approval" as const,
      reasons: ["Existing Calendar mutation requires content-bound owner confirmation"]
    }
  };
  const contractHash = hashObject({ id: contractId, runId, kind: "calendar_update", exact });
  saveContract({
    id: contractId,
    runId,
    kind: "calendar_update",
    status: "pending_approval",
    exact,
    hash: contractHash,
    approvedAt: null
  });
  appendAudit(runId, "approval.requested", { contractId, contractHash, exactCalendarChange: exact });
  updateRun(runId, "waiting_approval", "Waiting for exact Calendar approval", {
    result: { approvalRequired: true, contractId, contractHash }
  });
  return runId;
}

export async function approveOwnerCalendarReschedule(
  input: { runId: string; contractId: string; contractHash: string },
  adapter: GoogleWorkspaceAdapter
): Promise<void> {
  if (isHalted()) throw new Error("The system is halted");
  const run = getRun(input.runId);
  const contract = getContract(input.contractId);
  if (!run || !contract || contract.runId !== run.id) throw new Error("Run or Calendar contract not found");
  if (run.status !== "waiting_approval" || contract.status !== "pending_approval") {
    throw new Error("This Calendar contract is not awaiting approval");
  }
  if (contract.hash !== input.contractHash) throw new Error("Approval did not match the exact Calendar contract");
  if (hashObject({ id: contract.id, runId: contract.runId, kind: contract.kind, exact: contract.exact }) !== contract.hash) {
    throw new Error("Calendar contract content changed after proposal");
  }
  const parsed = calendarRescheduleContractSchema.safeParse(contract.exact);
  if (!parsed.success) throw new Error("Calendar contract no longer matches the executable schema");
  const exact = parsed.data;
  updateContractStatus(contract.id, "approved");
  updateRun(run.id, "running", "Calendar approval verified");
  appendAudit(run.id, "approval.granted", { contractId: contract.id, contractHash: contract.hash, actor: "telegram-owner" });
  try {
    if (isHalted()) throw new Error("The system was halted before Calendar execution");
    const signal = getRunCancellationSignal(run.id);
    const current = await adapter.getCalendarEvent(exact.eventId, signal);
    const alreadyApplied = sameInstant(current.startsAt, exact.after.startsAt) && sameInstant(current.endsAt, exact.after.endsAt);
    if (!alreadyApplied) {
      if (
        current.etag !== exact.before.etag ||
        !sameInstant(current.startsAt, exact.before.startsAt) ||
        !sameInstant(current.endsAt, exact.before.endsAt)
      ) {
        throw new Error("Calendar event changed after approval was requested; stale approval was blocked");
      }
      const conflicts = await adapter.findCalendarConflicts(
        exact.after.startsAt,
        exact.after.endsAt,
        exact.eventId,
        signal
      );
      if (conflicts.length) {
        const conflict = conflicts[0];
        throw new Error(`Calendar conflict with “${conflict.title}” (${conflict.startsAt} → ${conflict.endsAt})`);
      }
      await adapter.rescheduleCalendarEvent({
        eventId: exact.eventId,
        expectedEtag: exact.before.etag,
        startsAt: exact.after.startsAt,
        endsAt: exact.after.endsAt
      }, signal);
    }
    if (!(await adapter.verifyCalendarReschedule(exact.eventId, exact.after.startsAt, exact.after.endsAt, signal))) {
      throw new Error("Calendar reschedule verification failed");
    }
    updateContractStatus(contract.id, "executed");
    appendAudit(run.id, "tool.calendar.rescheduled", {
      contractHash: contract.hash,
      eventId: exact.eventId,
      idempotentReplay: alreadyApplied,
      verified: true
    });
    updateRun(run.id, "completed", "Completed and verified", {
      result: { eventId: exact.eventId, title: exact.title, startsAt: exact.after.startsAt, endsAt: exact.after.endsAt }
    });
    appendAudit(run.id, "run.completed", { verified: true });
    releaseRunCancellation(run.id);
  } catch (error) {
    if (isHalted() || (error instanceof Error && error.name === "AbortError")) {
      updateRun(run.id, "cancelled", "Cancelled by global kill switch");
      appendAudit(run.id, "run.cancelled", { reason: "Global kill switch interrupted Calendar reschedule" });
      releaseRunCancellation(run.id);
      throw error;
    }
    const message = error instanceof Error ? error.message : "Unknown Calendar reschedule failure";
    updateRun(run.id, "failed", "Calendar reschedule failed", { error: message });
    appendAudit(run.id, "run.failed", { error: message, failedClosed: true, approvalPreserved: true });
    releaseRunCancellation(run.id);
    throw error;
  }
}
