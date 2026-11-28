import { beforeEach, describe, expect, it } from "vitest";
import { dashboardState, getRun, resetJudgeDataForTests } from "./db.js";
import { startOwnerCalendarCreate, startOwnerEmailDraft, type ConversationIntent } from "./conversation.js";
import type { CalendarEventRecord } from "../shared/types.js";
import type { MailToolAction, ToolAdapter } from "./tool-adapters.js";

class FakeAdapter implements ToolAdapter {
  readonly name = "mock" as const;
  calendarWrites: CalendarEventRecord[] = [];
  mailWrites: MailToolAction[] = [];
  async upsertCalendar(event: CalendarEventRecord) {
    this.calendarWrites.push(event);
    return { created: true, eventId: "event-1" };
  }
  async verifyCalendar() {
    return true;
  }
  async sendMail(action: MailToolAction) {
    this.mailWrites.push(action);
    return { sent: true, messageId: "mail-1" };
  }
  async verifyMail() {
    return true;
  }
}

function intent(overrides: Partial<ConversationIntent>): ConversationIntent {
  return {
    intent: "unknown",
    recipient: null,
    subject: null,
    body: null,
    eventTitle: null,
    start: null,
    end: null,
    ambiguities: [],
    ...overrides
  };
}

describe("Telegram conversation actions", () => {
  beforeEach(() => resetJudgeDataForTests());

  it("creates and verifies a bounded owner-requested calendar event", async () => {
    const adapter = new FakeAdapter();
    const start = new Date(Date.now() + 24 * 60 * 60_000);
    const end = new Date(start.getTime() + 60 * 60_000);
    const runId = await startOwnerCalendarCreate(
      intent({ intent: "create_calendar_event", eventTitle: "Study block", start: start.toISOString(), end: end.toISOString() }),
      "telegram:42:100",
      adapter
    );
    expect(getRun(runId)?.status).toBe("completed");
    expect(adapter.calendarWrites).toHaveLength(1);
    expect(adapter.calendarWrites[0]).toMatchObject({ sourceMessageId: "telegram:42:100", title: "Study block" });
  });

  it("creates only an exact pending contract for a drafted email", () => {
    const runId = startOwnerEmailDraft(
      intent({
        intent: "draft_email",
        recipient: "maya@example.com",
        subject: "Running late",
        body: "Hi Maya, I will be about ten minutes late. Sorry for the delay."
      }),
      "telegram:42:101"
    );
    expect(getRun(runId)?.status).toBe("waiting_approval");
    const contract = dashboardState().contracts.find((candidate) => candidate.runId === runId);
    expect(contract).toMatchObject({ kind: "email_send", status: "pending_approval" });
    expect(contract?.exact).toMatchObject({
      to: ["maya@example.com"],
      cc: [],
      bcc: [],
      attachments: [],
      sourceMessageId: "telegram:42:101"
    });
  });

  it("fails closed when a calendar request is ambiguous", async () => {
    const adapter = new FakeAdapter();
    await expect(
      startOwnerCalendarCreate(
        intent({ intent: "create_calendar_event", ambiguities: ["start time is missing"] }),
        "telegram:42:102",
        adapter
      )
    ).rejects.toThrow("I need clarification");
    expect(adapter.calendarWrites).toHaveLength(0);
  });
});
