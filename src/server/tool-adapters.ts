import type { CalendarEventRecord } from "../shared/types.js";
import {
  createOutboxMessage,
  getCalendarEventBySourceMessageId,
  getOutboxMessageByIdempotencyKey,
  upsertCalendarEvent
} from "./db.js";

export interface MailToolAction {
  id: string;
  runId: string;
  idempotencyKey: string;
  recipient: string;
  subject: string;
  body: string;
  sourceMessageId: string;
  threadId?: string;
  inReplyTo?: string;
}

export interface ToolAdapter {
  readonly name: "mock" | "google";
  upsertCalendar(event: CalendarEventRecord, signal?: AbortSignal): Promise<{ created: boolean; eventId: string }>;
  verifyCalendar(event: CalendarEventRecord, eventId: string, signal?: AbortSignal): Promise<boolean>;
  sendMail(action: MailToolAction, signal?: AbortSignal): Promise<{ sent: boolean; messageId: string }>;
  verifyMail(action: MailToolAction, messageId: string, signal?: AbortSignal): Promise<boolean>;
}

export const mockToolAdapter: ToolAdapter = {
  name: "mock",
  async upsertCalendar(event) {
    const result = upsertCalendarEvent(event);
    return { created: result.created, eventId: result.event.id };
  },
  async verifyCalendar(event) {
    const persisted = getCalendarEventBySourceMessageId(event.sourceMessageId);
    return (
      persisted?.startsAt === event.startsAt &&
      persisted?.endsAt === event.endsAt &&
      persisted?.title === event.title &&
      persisted?.sourceLink === event.sourceLink
    );
  },
  async sendMail(action) {
    const sent = createOutboxMessage({
      id: action.id,
      runId: action.runId,
      idempotencyKey: action.idempotencyKey,
      recipient: action.recipient,
      subject: action.subject,
      body: action.body
    });
    const persisted = getOutboxMessageByIdempotencyKey(action.idempotencyKey);
    return { sent, messageId: persisted?.id ?? action.id };
  },
  async verifyMail(action) {
    const persisted = getOutboxMessageByIdempotencyKey(action.idempotencyKey);
    return (
      persisted?.recipient === action.recipient &&
      persisted?.subject === action.subject &&
      persisted?.body === action.body &&
      persisted?.status === "sent"
    );
  }
};

export async function resolveToolAdapter(name: "mock" | "google"): Promise<ToolAdapter> {
  if (name === "mock") return mockToolAdapter;
  const { GoogleWorkspaceAdapter } = await import("./google-workspace.js");
  return new GoogleWorkspaceAdapter();
}
