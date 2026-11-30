import { beforeEach, describe, expect, it } from "vitest";
import { countOutboxMessages, createRun, resetJudgeDataForTests } from "./db.js";
import type { GoogleAuthService } from "./google-auth.js";
import {
  CalendarConflictError,
  EmailBodyTooLargeError,
  gmailSenderAuthenticated,
  GoogleWorkspaceAdapter
} from "./google-workspace.js";

class FakeGoogleAuth {
  calls: Array<{ url: string; init: RequestInit }> = [];
  constructor(private readonly responses: unknown[]) {}

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    this.calls.push({ url, init });
    const next = this.responses.shift();
    if (next === undefined) throw new Error(`Unexpected Google call: ${url}`);
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  }
}

function asAuth(fake: FakeGoogleAuth): GoogleAuthService {
  return fake as unknown as GoogleAuthService;
}

const gmailHeaders = [
  { name: "From", value: "Maya Example <maya@acme.example>" },
  { name: "Subject", value: "Interview moved" },
  { name: "Message-ID", value: "<source-message@example.com>" },
  {
    name: "Authentication-Results",
    value:
      "mx.google.com; spf=pass smtp.mailfrom=maya@acme.example; dkim=pass header.i=@acme.example; dmarc=pass header.from=acme.example"
  }
];

describe("Google Workspace adapter", () => {
  beforeEach(async () => resetJudgeDataForTests());

  it("requires trusted aligned Gmail authentication identities", () => {
    expect(gmailSenderAuthenticated(gmailHeaders, "acme.example")).toBe(true);
    expect(
      gmailSenderAuthenticated(
        [
          { name: "Authentication-Results", value: "mx.google.com; spf=pass smtp.mailfrom=attacker@evil.test; dkim=pass header.i=@evil.test; dmarc=fail header.from=acme.example" }
        ],
        "acme.example"
      )
    ).toBe(false);
    expect(
      gmailSenderAuthenticated(
        [
          { name: "Authentication-Results", value: "mx.google.com; spf=pass smtp.mailfrom=maya@acme.example; dkim=pass header.i=@acme.example; dmarc=pass header.from=acme.example" },
          { name: "Authentication-Results", value: "mx.google.com; spf=pass smtp.mailfrom=attacker@evil.test; dkim=pass header.i=@evil.test; dmarc=pass header.from=evil.test" }
        ],
        "acme.example"
      )
    ).toBe(false);
    expect(
      gmailSenderAuthenticated(
        [
          { name: "ARC-Authentication-Results", value: "i=1; mx.google.com; spf=pass smtp.mailfrom=maya@acme.example; dkim=pass header.i=@acme.example; dmarc=pass header.from=acme.example" }
        ],
        "acme.example"
      )
    ).toBe(false);
  });

  it("keeps trusted Gmail metadata outside the model input boundary", async () => {
    const fake = new FakeGoogleAuth([
      {
        id: "gmail-1",
        threadId: "thread-1",
        payload: {
          mimeType: "text/plain",
          headers: gmailHeaders,
          body: { data: Buffer.from("Move the interview to December 2 at 11 AM IST.").toString("base64url") }
        }
      }
    ]);
    const email = await new GoogleWorkspaceAdapter(asAuth(fake)).readInboundEmail("gmail-1");
    expect(email).toMatchObject({
      provider: "google",
      messageId: "gmail-1",
      threadId: "thread-1",
      sender: "maya@acme.example",
      senderDomain: "acme.example",
      authenticated: true,
      rfc822MessageId: "<source-message@example.com>"
    });
  });

  it("rejects oversized email bodies with a typed non-retriable classification", async () => {
    const fake = new FakeGoogleAuth([
      {
        id: "gmail-large",
        threadId: "thread-large",
        payload: {
          mimeType: "text/plain",
          headers: gmailHeaders,
          body: { data: Buffer.alloc(32 * 1024 + 1, 65).toString("base64url") }
        }
      }
    ]);
    await expect(new GoogleWorkspaceAdapter(asAuth(fake)).readInboundEmail("gmail-large")).rejects.toBeInstanceOf(
      EmailBodyTooLargeError
    );
  });

  it("uses a private source marker for idempotent Calendar upsert and verifies the result", async () => {
    const event = {
      id: "local-event",
      sourceMessageId: "gmail-1",
      title: "Interview",
      startsAt: "2026-12-02T11:00:00+05:30",
      endsAt: "2026-12-02T11:45:00+05:30",
      sourceLink: "https://mail.google.com/mail/u/0/#inbox/gmail-1"
    };
    const providerEvent = {
      id: "google-event-1",
      status: "confirmed",
      summary: event.title,
      start: { dateTime: "2026-12-02T05:30:00Z", timeZone: "UTC" },
      end: { dateTime: "2026-12-02T06:15:00Z", timeZone: "UTC" },
      extendedProperties: { private: { agentwareSourceMessageId: event.sourceMessageId } }
    };
    const fake = new FakeGoogleAuth([{ items: [] }, { items: [] }, providerEvent, providerEvent]);
    const adapter = new GoogleWorkspaceAdapter(asAuth(fake));
    const result = await adapter.upsertCalendar(event);
    expect(result).toEqual({ created: true, eventId: "google-event-1" });
    expect(await adapter.verifyCalendar(event, result.eventId)).toBe(true);
    expect(fake.calls[0].url).toContain("privateExtendedProperty=agentwareSourceMessageId%3Dgmail-1");
    expect(fake.calls[1].url).toContain("timeMin=");
    expect(fake.calls[2].url).toContain("sendUpdates=none");
  });

  it("treats an unchanged marked Calendar event as a no-write replay", async () => {
    const event = {
      id: "local-event",
      sourceMessageId: "gmail-1",
      title: "Interview",
      startsAt: "2026-12-02T11:00:00+05:30",
      endsAt: "2026-12-02T11:45:00+05:30",
      sourceLink: "https://mail.google.com/mail/u/0/#inbox/gmail-1"
    };
    const providerEvent = {
      id: "google-event-1",
      status: "confirmed",
      summary: event.title,
      start: { dateTime: "2026-12-02T05:30:00Z", timeZone: "UTC" },
      end: { dateTime: "2026-12-02T06:15:00Z", timeZone: "UTC" },
      extendedProperties: { private: { agentwareSourceMessageId: event.sourceMessageId } }
    };
    const fake = new FakeGoogleAuth([{ items: [providerEvent] }, providerEvent]);
    const adapter = new GoogleWorkspaceAdapter(asAuth(fake));
    expect(await adapter.upsertCalendar(event)).toEqual({ created: false, eventId: "google-event-1" });
    expect(await adapter.verifyCalendar(event, "google-event-1")).toBe(true);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.every((call) => !call.init.method || call.init.method === "GET")).toBe(true);
  });

  it("blocks a Calendar write when another timed event overlaps", async () => {
    const event = {
      id: "local-event",
      sourceMessageId: "gmail-conflict",
      title: "Interview",
      startsAt: "2026-12-02T11:00:00+05:30",
      endsAt: "2026-12-02T11:45:00+05:30",
      sourceLink: "https://mail.google.com/mail/u/0/#inbox/gmail-conflict"
    };
    const conflict = {
      id: "busy-event",
      etag: '"busy"',
      status: "confirmed",
      summary: "Existing class",
      start: { dateTime: "2026-12-02T05:30:00Z" },
      end: { dateTime: "2026-12-02T06:30:00Z" }
    };
    const fake = new FakeGoogleAuth([{ items: [] }, { items: [conflict] }]);
    await expect(new GoogleWorkspaceAdapter(asAuth(fake)).upsertCalendar(event)).rejects.toBeInstanceOf(CalendarConflictError);
    expect(fake.calls.every((call) => !call.init.method || call.init.method === "GET")).toBe(true);
  });

  it("uses a deterministic RFC Message-ID and suppresses a repeated Gmail send", async () => {
    createRun("run-google", "reschedule");
    const action = {
      id: "local-mail",
      runId: "run-google",
      idempotencyKey: "a".repeat(64),
      recipient: "maya@acme.example",
      subject: "Re: Interview moved",
      body: "The new time works for me.",
      sourceMessageId: "gmail-1",
      threadId: "thread-1",
      inReplyTo: "<source-message@example.com>"
    };
    const metadata = {
      id: "sent-google-1",
      threadId: "thread-1",
      labelIds: ["SENT"],
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "To", value: action.recipient },
          { name: "Subject", value: action.subject },
          { name: "Message-ID", value: `<agentware.${action.idempotencyKey}@agentware.local>` }
        ],
        body: { data: Buffer.from(action.body).toString("base64url") }
      }
    };
    const fake = new FakeGoogleAuth([
      { messages: [] },
      { id: "sent-google-1", threadId: "thread-1" },
      metadata,
      metadata
    ]);
    const adapter = new GoogleWorkspaceAdapter(asAuth(fake));
    const first = await adapter.sendMail(action);
    expect(first).toEqual({ sent: true, messageId: "sent-google-1" });
    expect(await adapter.verifyMail(action, first.messageId)).toBe(true);
    const rawEnvelope = JSON.parse(String(fake.calls[1].init.body)) as { raw: string };
    expect(Buffer.from(rawEnvelope.raw, "base64url").toString("utf8")).toContain(
      `Message-ID: <agentware.${action.idempotencyKey}@agentware.local>`
    );
    const replay = await adapter.sendMail(action);
    expect(replay).toEqual({ sent: false, messageId: "sent-google-1" });
    expect(await adapter.verifyMail(action, replay.messageId)).toBe(true);
    expect(countOutboxMessages()).toBe(1);
  });

  it("searches timed Calendar events and reschedules with an ETag precondition", async () => {
    const before = {
      id: "event-1",
      etag: '"etag-1"',
      status: "confirmed",
      summary: "Interview",
      start: { dateTime: "2026-12-02T05:30:00Z" },
      end: { dateTime: "2026-12-02T06:15:00Z" }
    };
    const after = {
      ...before,
      etag: '"etag-2"',
      start: { dateTime: "2026-12-02T08:30:00Z" },
      end: { dateTime: "2026-12-02T09:15:00Z" }
    };
    const fake = new FakeGoogleAuth([{ items: [before] }, after, after]);
    const adapter = new GoogleWorkspaceAdapter(asAuth(fake));
    const matches = await adapter.findUpcomingCalendarEvents("interview");
    expect(matches).toHaveLength(1);
    await adapter.rescheduleCalendarEvent({
      eventId: "event-1",
      expectedEtag: '"etag-1"',
      startsAt: "2026-12-02T14:00:00+05:30",
      endsAt: "2026-12-02T14:45:00+05:30"
    });
    expect(fake.calls[1].init).toMatchObject({ method: "PATCH" });
    expect(new Headers(fake.calls[1].init.headers).get("if-match")).toBe('"etag-1"');
    expect(await adapter.verifyCalendarReschedule(
      "event-1",
      "2026-12-02T14:00:00+05:30",
      "2026-12-02T14:45:00+05:30"
    )).toBe(true);
  });
});
