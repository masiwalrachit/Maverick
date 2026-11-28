import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CalendarEventRecord } from "../shared/types.js";
import { createOutboxMessage, getOutboxMessageByIdempotencyKey, upsertCalendarEvent } from "./db.js";
import type { InboundEmail } from "./email.js";
import { GoogleAuthService } from "./google-auth.js";
import type { MailToolAction, ToolAdapter } from "./tool-adapters.js";
import type { EmailNotificationView } from "./email-notification.js";

const MAX_GOOGLE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_EMAIL_BODY_BYTES = 32 * 1024;
const MAX_NOTIFICATION_VIEW_BYTES = 8 * 1024;

export class EmailBodyTooLargeError extends Error {
  constructor() {
    super("Email body exceeded the 32 KiB extraction limit");
    this.name = "EmailBodyTooLargeError";
  }
}

export class CalendarConflictError extends Error {
  constructor(readonly conflicts: GoogleCalendarSummary[]) {
    const first = conflicts[0];
    super(
      first
        ? `Calendar conflict with “${first.title}” (${first.startsAt} → ${first.endsAt})`
        : "Calendar conflict detected"
    );
    this.name = "CalendarConflictError";
  }
}

const messageRefSchema = z.object({ id: z.string(), threadId: z.string().optional() });
const messageListSchema = z.object({ messages: z.array(messageRefSchema).optional() });
const headerSchema = z.object({ name: z.string(), value: z.string() });
const mimePartSchema: z.ZodType<GoogleMimePart> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    headers: z.array(headerSchema).optional(),
    body: z.object({ data: z.string().optional(), size: z.number().optional() }).optional(),
    parts: z.array(mimePartSchema).optional()
  })
);

interface GoogleMimePart {
  mimeType?: string;
  headers?: Array<{ name: string; value: string }>;
  body?: { data?: string; size?: number };
  parts?: GoogleMimePart[];
}

const gmailMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).optional(),
  payload: mimePartSchema
});

const calendarEventSchema = z.object({
  id: z.string(),
  etag: z.string().optional(),
  summary: z.string().optional(),
  status: z.string().optional(),
  start: z.object({ dateTime: z.string().optional() }).optional(),
  end: z.object({ dateTime: z.string().optional() }).optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional()
});

const calendarListSchema = z.object({ items: z.array(calendarEventSchema).optional() });

async function parseGoogleJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_GOOGLE_JSON_BYTES) throw new Error("Google API response exceeded 2 MiB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Google API returned invalid JSON with HTTP ${response.status}`);
  }
  if (!response.ok) throw new Error(`Google API request failed with HTTP ${response.status}`);
  return parsed;
}

function header(headers: Array<{ name: string; value: string }> | undefined, name: string): string | undefined {
  return headers?.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase())?.value;
}

function decodeBase64Url(data: string): string {
  const decoded = Buffer.from(data, "base64url");
  if (decoded.length > MAX_EMAIL_BODY_BYTES) throw new EmailBodyTooLargeError();
  return decoded.toString("utf8");
}

function plainText(part: GoogleMimePart): string | null {
  if (part.mimeType?.toLowerCase() === "text/plain" && part.body?.data) return decodeBase64Url(part.body.data);
  for (const child of part.parts ?? []) {
    const value = plainText(child);
    if (value !== null) return value;
  }
  if (!part.parts?.length && part.body?.data) return decodeBase64Url(part.body.data);
  return null;
}

function findMimePart(part: GoogleMimePart, mimeType: string): GoogleMimePart | null {
  if (part.mimeType?.toLowerCase() === mimeType && part.body?.data) return part;
  for (const child of part.parts ?? []) {
    const found = findMimePart(child, mimeType);
    if (found) return found;
  }
  return null;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function cleanBoundedEmailContent(raw: string, html = false): string {
  let text = raw;
  if (html) {
    text = text
      .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ");
    text = decodeHtmlEntities(text);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:on .{0,200}wrote:|-----\s*original message\s*-----|begin forwarded message:|from:\s+.+\n?$)/i.test(trimmed)) break;
    if (/^--\s*$/.test(trimmed) || /^sent from my\b/i.test(trimmed)) break;
    if (/^>/.test(trimmed)) continue;
    if (/\b(unsubscribe|view (?:this )?email in (?:your )?browser|tracking pixel|email preferences)\b/i.test(trimmed)) continue;
    if (/^https?:\/\/\S{120,}$/i.test(trimmed)) continue;
    const normalized = trimmed.replace(/\s+/g, " ");
    if (normalized || (kept.length && kept.at(-1) !== "")) kept.push(normalized);
  }
  const cleaned = kept.join("\n").trim();
  const bytes = Buffer.from(cleaned, "utf8");
  if (bytes.length <= MAX_NOTIFICATION_VIEW_BYTES) return cleaned;
  return bytes.subarray(0, MAX_NOTIFICATION_VIEW_BYTES).toString("utf8").replace(/\uFFFD$/g, "").trim();
}

function senderAddress(value: string): string {
  if (/\r|\n/.test(value)) throw new Error("Sender header contained a newline");
  const bracketed = /<([^<>\s]+@[^<>\s]+)>/.exec(value)?.[1];
  const candidate = (bracketed ?? value).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(candidate)) throw new Error("Sender address was invalid or ambiguous");
  return candidate;
}

function safeHeader(value: string, label: string): string {
  if (/\r|\n/.test(value)) throw new Error(`${label} contained a newline`);
  return value;
}

function sameInstant(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const leftTimestamp = Date.parse(left);
  const rightTimestamp = Date.parse(right);
  return Number.isFinite(leftTimestamp) && Number.isFinite(rightTimestamp) && leftTimestamp === rightTimestamp;
}

function encodeSubject(subject: string): string {
  return `=?UTF-8?B?${Buffer.from(safeHeader(subject, "Subject"), "utf8").toString("base64")}?=`;
}

function rawReply(action: MailToolAction, rfc822MessageId: string): string {
  const headers = [
    `To: ${safeHeader(action.recipient, "Recipient")}`,
    `Subject: ${encodeSubject(action.subject)}`,
    `Message-ID: ${rfc822MessageId}`,
    `X-AgentWare-Idempotency-Key: ${safeHeader(action.idempotencyKey, "Idempotency key")}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64"
  ];
  if (action.inReplyTo) {
    const replyId = safeHeader(action.inReplyTo, "In-Reply-To");
    headers.push(`In-Reply-To: ${replyId}`, `References: ${replyId}`);
  }
  return `${headers.join("\r\n")}\r\n\r\n${Buffer.from(action.body, "utf8").toString("base64")}`;
}

export interface GoogleMessageSummary {
  id: string;
  threadId: string;
  sender: string;
  subject: string;
}

export interface GoogleCalendarSummary {
  id: string;
  etag: string;
  title: string;
  startsAt: string;
  endsAt: string;
}

export class GoogleWorkspaceAdapter implements ToolAdapter {
  readonly name = "google" as const;

  constructor(private readonly auth = new GoogleAuthService()) {}

  async listMessages(query = process.env.AGENTWARE_GMAIL_QUERY ?? "is:unread newer_than:7d -from:me", limit = 5) {
    const params = new URLSearchParams({ q: query, maxResults: String(Math.min(Math.max(limit, 1), 20)) });
    const response = await this.auth.fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`);
    const list = messageListSchema.parse(await parseGoogleJson(response));
    const summaries: GoogleMessageSummary[] = [];
    for (const ref of list.messages ?? []) {
      const message = await this.getGmailMessage(ref.id, "metadata");
      summaries.push({
        id: message.id,
        threadId: message.threadId,
        sender: senderAddress(header(message.payload.headers, "From") ?? ""),
        subject: header(message.payload.headers, "Subject") ?? "(no subject)"
      });
    }
    return summaries;
  }

  private async getGmailMessage(id: string, format: "full" | "metadata", signal?: AbortSignal) {
    const params = new URLSearchParams({ format });
    if (format === "metadata") {
      params.append("metadataHeaders", "From");
      params.append("metadataHeaders", "Subject");
      params.append("metadataHeaders", "To");
      params.append("metadataHeaders", "Message-ID");
      params.append("metadataHeaders", "Authentication-Results");
      params.append("metadataHeaders", "ARC-Authentication-Results");
    }
    const response = await this.auth.fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?${params}`,
      { signal }
    );
    return gmailMessageSchema.parse(await parseGoogleJson(response));
  }

  async readInboundEmail(messageId: string): Promise<InboundEmail> {
    const message = await this.getGmailMessage(messageId, "full");
    const headers = message.payload.headers;
    const sender = senderAddress(header(headers, "From") ?? "");
    const authResults = [header(headers, "Authentication-Results"), header(headers, "ARC-Authentication-Results")]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const authenticated = /\bspf=pass\b/.test(authResults) && /\bdkim=pass\b/.test(authResults);
    const body = plainText(message.payload);
    if (!body?.trim()) throw new Error("Gmail message did not contain a bounded text body");
    return {
      provider: "google",
      messageId: message.id,
      threadId: message.threadId,
      rfc822MessageId: header(headers, "Message-ID"),
      sender,
      senderDomain: sender.split("@")[1],
      authenticated,
      subject: header(headers, "Subject") ?? "(no subject)",
      body,
      sourceLink: `https://mail.google.com/mail/u/0/#inbox/${message.id}`
    };
  }

  async readInboundEmailNotificationView(messageId: string): Promise<EmailNotificationView> {
    const message = await this.getGmailMessage(messageId, "full");
    const headers = message.payload.headers;
    const sender = senderAddress(header(headers, "From") ?? "");
    const authResults = [header(headers, "Authentication-Results"), header(headers, "ARC-Authentication-Results")]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const plainPart = findMimePart(message.payload, "text/plain");
    const htmlPart = plainPart ? null : findMimePart(message.payload, "text/html");
    const selected = plainPart ?? htmlPart;
    const raw = selected?.body?.data ? Buffer.from(selected.body.data, "base64url").toString("utf8") : "";
    const boundedContent = cleanBoundedEmailContent(raw, Boolean(htmlPart));
    return {
      messageId: message.id,
      sender,
      subject: header(headers, "Subject") ?? "(no subject)",
      sourceLink: `https://mail.google.com/mail/u/0/#inbox/${message.id}`,
      authenticated: /\bspf=pass\b/.test(authResults) && /\bdkim=pass\b/.test(authResults),
      boundedContent: boundedContent || "No readable newest-message text was available in the bounded view.",
      partial: true
    };
  }

  async listUpcomingCalendar(limit = 10): Promise<GoogleCalendarSummary[]> {
    const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID ?? "primary");
    const params = new URLSearchParams({
      timeMin: new Date().toISOString(),
      maxResults: String(Math.min(Math.max(limit, 1), 20)),
      singleEvents: "true",
      orderBy: "startTime",
      showDeleted: "false"
    });
    const response = await this.auth.fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?${params}`
    );
    return (calendarListSchema.parse(await parseGoogleJson(response)).items ?? [])
      .filter((event) => event.status !== "cancelled" && event.etag && event.start?.dateTime && event.end?.dateTime)
      .map((event) => ({
        id: event.id,
        etag: event.etag!,
        title: event.summary ?? "(untitled event)",
        startsAt: event.start!.dateTime!,
        endsAt: event.end!.dateTime!
      }));
  }

  async findUpcomingCalendarEvents(titleQuery: string, limit = 20): Promise<GoogleCalendarSummary[]> {
    const normalizedQuery = titleQuery.trim().toLocaleLowerCase().replace(/\s+/g, " ");
    if (normalizedQuery.length < 2) throw new Error("Calendar search text is too short");
    const events = await this.listUpcomingCalendar(limit);
    const exact = events.filter((event) => event.title.toLocaleLowerCase().replace(/\s+/g, " ") === normalizedQuery);
    if (exact.length) return exact;
    return events.filter((event) => event.title.toLocaleLowerCase().replace(/\s+/g, " ").includes(normalizedQuery));
  }

  async findCalendarConflicts(
    startsAt: string,
    endsAt: string,
    excludeEventId?: string,
    signal?: AbortSignal
  ): Promise<GoogleCalendarSummary[]> {
    const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID ?? "primary");
    const params = new URLSearchParams({
      timeMin: new Date(startsAt).toISOString(),
      timeMax: new Date(endsAt).toISOString(),
      maxResults: "20",
      singleEvents: "true",
      orderBy: "startTime",
      showDeleted: "false"
    });
    const response = await this.auth.fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?${params}`,
      { signal }
    );
    return (calendarListSchema.parse(await parseGoogleJson(response)).items ?? [])
      .filter(
        (event) =>
          event.id !== excludeEventId &&
          event.status !== "cancelled" &&
          event.etag &&
          event.start?.dateTime &&
          event.end?.dateTime
      )
      .map((event) => ({
        id: event.id,
        etag: event.etag!,
        title: event.summary ?? "(untitled event)",
        startsAt: event.start!.dateTime!,
        endsAt: event.end!.dateTime!
      }));
  }

  async getCalendarEvent(eventId: string, signal?: AbortSignal): Promise<GoogleCalendarSummary> {
    const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID ?? "primary");
    const response = await this.auth.fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${encodeURIComponent(eventId)}`,
      { signal }
    );
    const event = calendarEventSchema.parse(await parseGoogleJson(response));
    if (event.status === "cancelled" || !event.etag || !event.start?.dateTime || !event.end?.dateTime) {
      throw new Error("Calendar event is cancelled or not a timed event");
    }
    return {
      id: event.id,
      etag: event.etag,
      title: event.summary ?? "(untitled event)",
      startsAt: event.start.dateTime,
      endsAt: event.end.dateTime
    };
  }

  async rescheduleCalendarEvent(input: {
    eventId: string;
    expectedEtag: string;
    startsAt: string;
    endsAt: string;
  }, signal?: AbortSignal): Promise<GoogleCalendarSummary> {
    const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID ?? "primary");
    const response = await this.auth.fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${encodeURIComponent(input.eventId)}?sendUpdates=none`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", "if-match": input.expectedEtag },
        signal,
        body: JSON.stringify({
          start: { dateTime: input.startsAt },
          end: { dateTime: input.endsAt }
        })
      }
    );
    const event = calendarEventSchema.parse(await parseGoogleJson(response));
    if (!event.etag || !event.start?.dateTime || !event.end?.dateTime) throw new Error("Updated Calendar event was incomplete");
    return {
      id: event.id,
      etag: event.etag,
      title: event.summary ?? "(untitled event)",
      startsAt: event.start.dateTime,
      endsAt: event.end.dateTime
    };
  }

  async verifyCalendarReschedule(eventId: string, startsAt: string, endsAt: string, signal?: AbortSignal): Promise<boolean> {
    const event = await this.getCalendarEvent(eventId, signal);
    return sameInstant(event.startsAt, startsAt) && sameInstant(event.endsAt, endsAt);
  }

  async upsertCalendar(event: CalendarEventRecord, signal?: AbortSignal): Promise<{ created: boolean; eventId: string }> {
    const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID ?? "primary");
    const marker = `agentwareSourceMessageId=${event.sourceMessageId}`;
    const listParams = new URLSearchParams({ privateExtendedProperty: marker, maxResults: "2", showDeleted: "false" });
    const listed = await this.auth.fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?${listParams}`,
      { signal }
    );
    const existing = calendarListSchema.parse(await parseGoogleJson(listed)).items?.[0];
    const body = {
      summary: event.title,
      description: `Managed by AgentWare from ${event.sourceLink}`,
      start: { dateTime: event.startsAt },
      end: { dateTime: event.endsAt },
      extendedProperties: { private: { agentwareSourceMessageId: event.sourceMessageId } }
    };
    let providerEvent;
    if (existing) {
      const unchanged =
        existing.status !== "cancelled" &&
        existing.summary === event.title &&
        sameInstant(existing.start?.dateTime, event.startsAt) &&
        sameInstant(existing.end?.dateTime, event.endsAt) &&
        existing.extendedProperties?.private?.agentwareSourceMessageId === event.sourceMessageId;
      if (unchanged) {
        providerEvent = existing;
      } else {
        const conflicts = await this.findCalendarConflicts(event.startsAt, event.endsAt, existing.id, signal);
        if (conflicts.length) throw new CalendarConflictError(conflicts);
        const response = await this.auth.fetch(
          `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${encodeURIComponent(existing.id)}?sendUpdates=none`,
          { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }
        );
        providerEvent = calendarEventSchema.parse(await parseGoogleJson(response));
      }
    } else {
      const conflicts = await this.findCalendarConflicts(event.startsAt, event.endsAt, undefined, signal);
      if (conflicts.length) throw new CalendarConflictError(conflicts);
      const response = await this.auth.fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?sendUpdates=none`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }
      );
      providerEvent = calendarEventSchema.parse(await parseGoogleJson(response));
    }
    upsertCalendarEvent(event);
    return { created: !existing, eventId: providerEvent.id };
  }

  async verifyCalendar(event: CalendarEventRecord, eventId: string, signal?: AbortSignal): Promise<boolean> {
    const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID ?? "primary");
    const response = await this.auth.fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${encodeURIComponent(eventId)}`,
      { signal }
    );
    const persisted = calendarEventSchema.parse(await parseGoogleJson(response));
    return (
      persisted.status !== "cancelled" &&
      persisted.summary === event.title &&
      sameInstant(persisted.start?.dateTime, event.startsAt) &&
      sameInstant(persisted.end?.dateTime, event.endsAt) &&
      persisted.extendedProperties?.private?.agentwareSourceMessageId === event.sourceMessageId
    );
  }

  async sendMail(action: MailToolAction, signal?: AbortSignal): Promise<{ sent: boolean; messageId: string }> {
    const rfc822MessageId = `<agentware.${action.idempotencyKey}@agentware.local>`;
    const localRecord = getOutboxMessageByIdempotencyKey(action.idempotencyKey);
    if (localRecord?.providerMessageId) {
      return { sent: false, messageId: localRecord.providerMessageId };
    }
    const query = new URLSearchParams({ q: `in:sent rfc822msgid:${rfc822MessageId}`, maxResults: "2" });
    const search = await this.auth.fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${query}`, { signal });
    const existing = messageListSchema.parse(await parseGoogleJson(search)).messages?.[0];
    if (existing) {
      createOutboxMessage({
        id: randomUUID(),
        runId: action.runId,
        idempotencyKey: action.idempotencyKey,
        providerMessageId: existing.id,
        recipient: action.recipient,
        subject: action.subject,
        body: action.body
      });
      return { sent: false, messageId: existing.id };
    }
    const raw = Buffer.from(rawReply(action, rfc822MessageId), "utf8").toString("base64url");
    const response = await this.auth.fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({ raw, ...(action.threadId ? { threadId: action.threadId } : {}) })
    });
    const sent = messageRefSchema.parse(await parseGoogleJson(response));
    createOutboxMessage({
      id: randomUUID(),
      runId: action.runId,
      idempotencyKey: action.idempotencyKey,
      providerMessageId: sent.id,
      recipient: action.recipient,
      subject: action.subject,
      body: action.body
    });
    return { sent: true, messageId: sent.id };
  }

  async verifyMail(action: MailToolAction, messageId: string, signal?: AbortSignal): Promise<boolean> {
    const message = await this.getGmailMessage(messageId, "full", signal);
    const to = header(message.payload.headers, "To")?.toLowerCase();
    const subject = header(message.payload.headers, "Subject");
    const body = plainText(message.payload);
    const localRecord = getOutboxMessageByIdempotencyKey(action.idempotencyKey);
    return (
      message.labelIds?.includes("SENT") === true &&
      to === action.recipient.toLowerCase() &&
      subject === action.subject &&
      body === action.body &&
      (!action.threadId || message.threadId === action.threadId) &&
      localRecord?.providerMessageId === messageId &&
      localRecord?.recipient === action.recipient &&
      localRecord?.body === action.body
    );
  }
}
