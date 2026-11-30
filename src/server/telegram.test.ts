import { beforeEach, describe, expect, it } from "vitest";
import { createRun, dashboardState, getAuditEvents, isHalted, resetJudgeDataForTests, updateRun } from "./db.js";
import { seededExtractor } from "./extractor.js";
import {
  type InlineKeyboardMarkup,
  parseTelegramCommand,
  TelegramController,
  type TelegramTransport,
  type TelegramUpdate
} from "./telegram.js";
import { startRun } from "./workflow.js";
import type { InboundEmail } from "./email.js";
import type { GmailInboxSource } from "./telegram.js";
import type { ConversationParser } from "./conversation.js";
import { EmailBodyTooLargeError } from "./google-workspace.js";
import type { EmailNotificationClassifier, EmailNotificationDecision } from "./email-notification.js";

class FakeTelegram implements TelegramTransport {
  messages: Array<{ chatId: string; text: string; replyMarkup?: InlineKeyboardMarkup }> = [];
  answers: Array<{ id: string; text: string }> = [];

  async getUpdates(): Promise<TelegramUpdate[]> {
    return [];
  }

  async sendMessage(chatId: string, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void> {
    this.messages.push({ chatId, text, replyMarkup });
  }

  async answerCallbackQuery(id: string, text: string): Promise<void> {
    this.answers.push({ id, text });
  }
}

class FakeGmail implements GmailInboxSource {
  readonly name = "google" as const;
  constructor(protected readonly email: InboundEmail) {}
  async listMessages() {
    return [{ id: this.email.messageId, sender: this.email.sender, subject: this.email.subject }];
  }
  async readInboundEmail() {
    return this.email;
  }
  async readInboundEmailNotificationView() {
    return {
      messageId: this.email.messageId,
      sender: this.email.sender,
      subject: this.email.subject,
      sourceLink: this.email.sourceLink,
      authenticated: this.email.authenticated,
      boundedContent: this.email.body.slice(0, 8 * 1024),
      securitySignals: [],
      calendarIssues: [],
      identityWarning: null,
      partial: true as const
    };
  }
  async upsertCalendar() {
    return { created: true, eventId: "event-1" };
  }
  async verifyCalendar() {
    return true;
  }
  async sendMail() {
    return { sent: true, messageId: "sent-1" };
  }
  async verifyMail() {
    return true;
  }
}

class LargeGmail extends FakeGmail {
  async readInboundEmail(): Promise<InboundEmail> {
    throw new EmailBodyTooLargeError();
  }
}

function gmailEmail(authenticated = true): InboundEmail {
  return {
    provider: "google",
    messageId: "gmail-notification-1",
    threadId: "thread-1",
    sender: "owner-test@example.com",
    senderDomain: "example.com",
    authenticated,
    subject: "Interview moved",
    body: "The interview moved to Wednesday at 11 AM. Please confirm.",
    sourceLink: "https://mail.google.com/mail/u/0/#inbox/gmail-notification-1"
  };
}

const emailConversationParser: ConversationParser = {
  async parse() {
    return {
      intent: "draft_email",
      recipient: "maya@example.com",
      subject: "Project update",
      body: "Hi Maya, the project is on schedule.",
      eventTitle: null,
      start: null,
      end: null,
      targetDateExplicit: false,
      ambiguities: []
    };
  }
};

function notificationClassifier(decision: EmailNotificationDecision): EmailNotificationClassifier {
  return { async classify() { return decision; } };
}

const suppressedNotification: EmailNotificationDecision = {
  notifyUser: false,
  importance: "low",
  shortSummary: "A routine promotional newsletter.",
  reason: "Promotional content",
  actionableRequest: null,
  deadline: null,
  possibleReplies: []
};

const calendarNotification: EmailNotificationDecision = {
  notifyUser: true,
  importance: "high",
  shortSummary: "The interview time changed.",
  reason: "Calendar update",
  actionableRequest: "Confirm the new interview time.",
  deadline: null,
  possibleReplies: ["Thanks, the new time works for me."]
};

async function waitForStatus(runId: string, status: string, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (dashboardState().runs.find((run) => run.id === runId)?.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Run ${runId} did not reach ${status}`);
}

function messageUpdate(chatId: number, text: string, userId = chatId): TelegramUpdate {
  return { update_id: 1, message: { message_id: 1, chat: { id: chatId }, from: { id: userId }, text } };
}

function callbackUpdate(chatId: number, data: string): TelegramUpdate {
  return {
    update_id: 2,
    callback_query: {
      id: "callback-1",
      from: { id: chatId },
      data,
      message: { message_id: 2, chat: { id: chatId }, from: { id: chatId } }
    }
  };
}

describe("Telegram owner channel", () => {
  beforeEach(async () => {
    await resetJudgeDataForTests();
    process.env.MAVERICK_ALLOWLISTED_SENDERS = "owner-test@example.com";
  });

  it("notifies once when a new authenticated allowlisted Gmail message arrives", async () => {
    const transport = new FakeTelegram();
    const started: string[] = [];
    const controller = new TelegramController(
      transport,
      "42",
      "42",
      (email) => {
        started.push(email.messageId);
        createRun("completed-notification-test-run", "reschedule");
        updateRun("completed-notification-test-run", "completed", "Done");
        return "completed-notification-test-run";
      },
      emailConversationParser,
      notificationClassifier(calendarNotification)
    );
    const gmail = new FakeGmail(gmailEmail());
    await controller.scanGmailInbox(gmail);
    await controller.scanGmailInbox(gmail);
    expect(started).toEqual(["gmail-notification-1"]);
    const arrivalMessages = transport.messages.filter((message) => message.text.includes("New email from owner-test@example.com"));
    expect(arrivalMessages).toHaveLength(1);
    expect(arrivalMessages[0].text).toContain("Open mail:");
  });

  it("notifies but never starts work for an unauthenticated Gmail sender", async () => {
    const transport = new FakeTelegram();
    let started = false;
    const controller = new TelegramController(
      transport,
      "42",
      "42",
      () => {
        started = true;
        return "never";
      },
      emailConversationParser,
      notificationClassifier(calendarNotification)
    );
    await controller.scanGmailInbox(new FakeGmail(gmailEmail(false)));
    expect(started).toBe(false);
    expect(transport.messages).toHaveLength(1);
    expect(transport.messages[0].text).toContain("Sender authentication: not verified");
  });

  it("notifies once for important oversized mail without starting tool work", async () => {
    const transport = new FakeTelegram();
    let started = false;
    const controller = new TelegramController(
      transport,
      "42",
      "42",
      () => { started = true; return "never"; },
      emailConversationParser,
      notificationClassifier(suppressedNotification)
    );
    const important = { ...gmailEmail(), subject: "Security alert: new sign-in", body: "A new sign-in was detected. Review your account." };
    const gmail = new LargeGmail(important);
    await controller.scanGmailInbox(gmail);
    await controller.scanGmailInbox(gmail);
    expect(transport.messages).toHaveLength(1);
    expect(transport.messages[0].text).toContain("New email from owner-test@example.com");
    expect(transport.messages[0].text).toContain("Security alert");
    expect(transport.messages[0].text).not.toContain("32 KiB");
    expect(started).toBe(false);
  });

  it("suppresses an oversized promotion once and never starts tool work", async () => {
    const transport = new FakeTelegram();
    let started = false;
    const controller = new TelegramController(
      transport,
      "42",
      "42",
      () => { started = true; return "never"; },
      emailConversationParser,
      notificationClassifier(suppressedNotification)
    );
    const promotion = { ...gmailEmail(), subject: "Weekend sale", body: "Save 40 percent on selected plans." };
    const gmail = new LargeGmail(promotion);
    await controller.scanGmailInbox(gmail);
    await controller.scanGmailInbox(gmail);
    expect(transport.messages).toHaveLength(0);
    expect(started).toBe(false);
  });

  it("parses owner commands including plain stop and addressed commands", () => {
    expect(parseTelegramCommand("stop")).toBe("stop");
    expect(parseTelegramCommand(" /stop@maverick_bot ")).toBe("stop");
    expect(parseTelegramCommand("/run reviewed")).toBe("demo");
    expect(parseTelegramCommand("please stop")).toBeNull();
  });

  it("ignores commands from any chat except the configured owner", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(transport, "42");
    await controller.handleUpdate(messageUpdate(99, "/stop"));
    expect(isHalted()).toBe(false);
    expect(transport.messages).toHaveLength(0);
  });

  it("rejects a non-owner user even when they post inside the configured chat", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(transport, "-1001", "42");
    await controller.handleUpdate(messageUpdate(-1001, "/stop", 99));
    expect(isHalted()).toBe(false);
    expect(transport.messages).toHaveLength(0);
  });

  it("persists stop and cancels active work before its next tool boundary", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(transport, "42");
    const runId = startRun("reschedule", { extractor: seededExtractor, stepDelayMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await controller.handleUpdate(messageUpdate(42, "stop"));
    await waitForStatus(runId, "cancelled");
    expect(isHalted()).toBe(true);
    expect(transport.messages.at(-1)?.text).toContain("halted persistently");
  });

  it("keeps execution halted until a separate matching resume callback", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(transport, "42");
    await controller.handleUpdate(messageUpdate(42, "/stop"));
    await controller.handleUpdate(messageUpdate(42, "/resume"));
    expect(isHalted()).toBe(true);
    const callbackData = transport.messages.at(-1)?.replyMarkup?.inline_keyboard[0][0].callback_data;
    expect(callbackData).toMatch(/^resume:[a-f0-9]{32}$/);
    await controller.handleUpdate(callbackUpdate(42, callbackData!));
    expect(isHalted()).toBe(false);
    expect(transport.answers.at(-1)?.text).toBe("Execution resumed");
  });

  it("approves only the exact pending contract shown to the owner", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(transport, "42");
    const runId = startRun("reschedule", { extractor: seededExtractor, stepDelayMs: 0 });
    await waitForStatus(runId, "waiting_approval");
    await controller.watchRun(runId);
    const approvalMessage = transport.messages.at(-1);
    expect(approvalMessage?.text).toContain("Approval required for this exact email");
    const callbackData = approvalMessage?.replyMarkup?.inline_keyboard[0][0].callback_data;
    expect(callbackData).toMatch(/^approve:[0-9a-f-]{36}:[a-f0-9]{12}$/);
    await controller.handleUpdate(callbackUpdate(42, callbackData!));
    await waitForStatus(runId, "completed");
    expect(dashboardState().runs.find((run) => run.id === runId)?.result).toMatchObject({ messageSent: true });
    expect(transport.answers.at(-1)?.text).toBe("Exact message approved");
  });

  it("rejects a callback whose hash prefix does not match the pending message", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(transport, "42");
    const runId = startRun("reschedule", { extractor: seededExtractor, stepDelayMs: 0 });
    await waitForStatus(runId, "waiting_approval");
    const contract = dashboardState().contracts.find(
      (candidate) => candidate.runId === runId && candidate.status === "pending_approval"
    );
    await controller.handleUpdate(callbackUpdate(42, `approve:${contract!.id}:000000000000`));
    expect(dashboardState().runs.find((run) => run.id === runId)?.status).toBe("waiting_approval");
    expect(transport.answers.at(-1)?.text).toContain("no longer matches");
  });

  it("turns an owner chat request into an exact email approval without sending", async () => {
    const transport = new FakeTelegram();
    const controller = new TelegramController(
      transport,
      "42",
      "42",
      () => "unused",
      emailConversationParser
    );
    await controller.handleUpdate(messageUpdate(42, "Tell maya@example.com the project is on schedule"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const pending = dashboardState().contracts.find((contract) => contract.status === "pending_approval");
    expect(pending?.exact).toMatchObject({ to: ["maya@example.com"], subject: "Project update" });
    expect(transport.messages.some((message) => message.text.includes("Approval required for this exact email"))).toBe(true);
    await controller.handleUpdate(callbackUpdate(42, `reject:${pending!.id}:${pending!.hash.slice(0, 12)}`));
    expect(dashboardState().runs.find((run) => run.id === pending!.runId)?.status).toBe("cancelled");
    expect(transport.messages.at(-1)?.text).toContain("Nothing was sent");
  });

  it("restores a persisted pending approval after the Telegram worker restarts", async () => {
    const runId = startRun("reschedule", { extractor: seededExtractor, stepDelayMs: 0 });
    await waitForStatus(runId, "waiting_approval");
    expect(getAuditEvents(runId).some((event) => event.type === "approval.requested")).toBe(true);
    const transport = new FakeTelegram();
    const restartedController = new TelegramController(transport, "42");
    expect(await restartedController.recoverPendingApprovals()).toBe(1);
    expect(transport.messages).toHaveLength(1);
    expect(transport.messages[0].text).toContain("Approval required for this exact email");
  });
});
