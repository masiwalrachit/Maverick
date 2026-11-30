import { beforeEach, describe, expect, it } from "vitest";
import { dashboardState, getRun, resetJudgeDataForTests } from "./db.js";
import {
  approveOwnerCalendarReschedule,
  hasExplicitDateReference,
  startOwnerCalendarCreate,
  startOwnerCalendarReschedule,
  startOwnerEmailDraft,
  type ConversationIntent
} from "./conversation.js";
import type { CalendarEventRecord } from "../shared/types.js";
import type { MailToolAction, ToolAdapter } from "./tool-adapters.js";
import type { GoogleCalendarSummary, GoogleWorkspaceAdapter } from "./google-workspace.js";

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

class FakeCalendarAdapter extends FakeAdapter {
  events: GoogleCalendarSummary[];
  conflicts: GoogleCalendarSummary[] = [];
  reschedules: Array<{ eventId: string; expectedEtag: string; startsAt: string; endsAt: string }> = [];
  constructor(events: GoogleCalendarSummary[]) {
    super();
    this.events = events;
  }
  async findUpcomingCalendarEvents(query: string) {
    return this.events.filter((event) => event.title.toLowerCase().includes(query.toLowerCase()));
  }
  async getCalendarEvent(eventId: string) {
    const event = this.events.find((candidate) => candidate.id === eventId);
    if (!event) throw new Error("missing event");
    return event;
  }
  async findCalendarConflicts() {
    return this.conflicts;
  }
  async rescheduleCalendarEvent(input: { eventId: string; expectedEtag: string; startsAt: string; endsAt: string }) {
    this.reschedules.push(input);
    const index = this.events.findIndex((event) => event.id === input.eventId);
    const updated = { ...this.events[index], etag: '"etag-2"', startsAt: input.startsAt, endsAt: input.endsAt };
    this.events[index] = updated;
    return updated;
  }
  async verifyCalendarReschedule(eventId: string, startsAt: string, endsAt: string) {
    const event = await this.getCalendarEvent(eventId);
    return Date.parse(event.startsAt) === Date.parse(startsAt) && Date.parse(event.endsAt) === Date.parse(endsAt);
  }
}

function asGoogle(fake: FakeCalendarAdapter): GoogleWorkspaceAdapter {
  return fake as unknown as GoogleWorkspaceAdapter;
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
    targetDateExplicit: false,
    ambiguities: [],
    ...overrides
  };
}

describe("Telegram conversation actions", () => {
  beforeEach(async () => resetJudgeDataForTests());

  it("detects explicit dates deterministically instead of trusting the model", () => {
    expect(hasExplicitDateReference("Move my interview on December 2, 2026 to 2 PM")).toBe(true);
    expect(hasExplicitDateReference("Move my interview tomorrow to 2 PM")).toBe(true);
    expect(hasExplicitDateReference("Move my interview next Monday to 2 PM")).toBe(true);
    expect(hasExplicitDateReference("Move my interview to 2 PM")).toBe(false);
  });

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

  it("requires exact approval before rescheduling one matched event", async () => {
    const oldStart = new Date(Date.now() + 48 * 60 * 60_000);
    const oldEnd = new Date(oldStart.getTime() + 45 * 60_000);
    const newStart = new Date(oldStart.getTime() + 3 * 60 * 60_000);
    const adapter = new FakeCalendarAdapter([
      { id: "event-1", etag: '"etag-1"', title: "Interview", startsAt: oldStart.toISOString(), endsAt: oldEnd.toISOString() }
    ]);
    const runId = await startOwnerCalendarReschedule(
      intent({ intent: "reschedule_calendar_event", eventTitle: "Interview", start: newStart.toISOString(), targetDateExplicit: true }),
      "telegram:42:103",
      asGoogle(adapter)
    );
    expect(getRun(runId)?.status).toBe("waiting_approval");
    expect(adapter.reschedules).toHaveLength(0);
    const contract = dashboardState().contracts.find((candidate) => candidate.runId === runId)!;
    expect(contract.exact).toMatchObject({
      eventId: "event-1",
      before: { etag: '"etag-1"' },
      after: { startsAt: newStart.toISOString() }
    });
    await approveOwnerCalendarReschedule(
      { runId, contractId: contract.id, contractHash: contract.hash },
      asGoogle(adapter)
    );
    expect(adapter.reschedules).toHaveLength(1);
    expect(getRun(runId)?.status).toBe("completed");
  });

  it("blocks stale Calendar approval when the matched event changes", async () => {
    const oldStart = new Date(Date.now() + 72 * 60 * 60_000);
    const oldEnd = new Date(oldStart.getTime() + 60 * 60_000);
    const newStart = new Date(oldStart.getTime() + 2 * 60 * 60_000);
    const adapter = new FakeCalendarAdapter([
      { id: "event-2", etag: '"etag-1"', title: "Interview", startsAt: oldStart.toISOString(), endsAt: oldEnd.toISOString() }
    ]);
    const runId = await startOwnerCalendarReschedule(
      intent({ intent: "reschedule_calendar_event", eventTitle: "Interview", start: newStart.toISOString(), targetDateExplicit: true }),
      "telegram:42:104",
      asGoogle(adapter)
    );
    const contract = dashboardState().contracts.find((candidate) => candidate.runId === runId)!;
    adapter.events[0] = { ...adapter.events[0], etag: '"changed"' };
    await expect(
      approveOwnerCalendarReschedule(
        { runId, contractId: contract.id, contractHash: contract.hash },
        asGoogle(adapter)
      )
    ).rejects.toThrow("stale approval was blocked");
    expect(adapter.reschedules).toHaveLength(0);
    expect(getRun(runId)?.status).toBe("failed");
  });

  it("blocks an approved reschedule when a conflicting event appears", async () => {
    const oldStart = new Date(Date.now() + 80 * 60 * 60_000);
    const oldEnd = new Date(oldStart.getTime() + 60 * 60_000);
    const newStart = new Date(oldStart.getTime() + 3 * 60 * 60_000);
    const adapter = new FakeCalendarAdapter([
      { id: "event-3", etag: '"etag-1"', title: "Interview", startsAt: oldStart.toISOString(), endsAt: oldEnd.toISOString() }
    ]);
    const runId = await startOwnerCalendarReschedule(
      intent({ intent: "reschedule_calendar_event", eventTitle: "Interview", start: newStart.toISOString(), targetDateExplicit: true }),
      "telegram:42:106",
      asGoogle(adapter)
    );
    const contract = dashboardState().contracts.find((candidate) => candidate.runId === runId)!;
    adapter.conflicts = [
      {
        id: "conflict-1",
        etag: '"conflict"',
        title: "Class",
        startsAt: newStart.toISOString(),
        endsAt: new Date(newStart.getTime() + 2 * 60 * 60_000).toISOString()
      }
    ];
    await expect(
      approveOwnerCalendarReschedule(
        { runId, contractId: contract.id, contractHash: contract.hash },
        asGoogle(adapter)
      )
    ).rejects.toThrow("Calendar conflict");
    expect(adapter.reschedules).toHaveLength(0);
  });

  it("makes no contract when multiple Calendar events match", async () => {
    const start = new Date(Date.now() + 96 * 60 * 60_000).toISOString();
    const end = new Date(Date.now() + 97 * 60 * 60_000).toISOString();
    const adapter = new FakeCalendarAdapter([
      { id: "event-1", etag: '"a"', title: "Interview A", startsAt: start, endsAt: end },
      { id: "event-2", etag: '"b"', title: "Interview B", startsAt: start, endsAt: end }
    ]);
    await expect(
      startOwnerCalendarReschedule(
        intent({ intent: "reschedule_calendar_event", eventTitle: "Interview", start, targetDateExplicit: true }),
        "telegram:42:105",
        asGoogle(adapter)
      )
    ).rejects.toThrow("Multiple events matched");
    expect(dashboardState().contracts).toHaveLength(0);
  });
});
