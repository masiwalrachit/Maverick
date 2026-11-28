import { beforeEach, describe, expect, it } from "vitest";
import { dashboardState, isHalted, resetJudgeDataForTests } from "./db.js";
import { seededExtractor } from "./extractor.js";
import {
  type InlineKeyboardMarkup,
  parseTelegramCommand,
  TelegramController,
  type TelegramTransport,
  type TelegramUpdate
} from "./telegram.js";
import { startRun } from "./workflow.js";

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
  beforeEach(() => resetJudgeDataForTests());

  it("parses owner commands including plain stop and addressed commands", () => {
    expect(parseTelegramCommand("stop")).toBe("stop");
    expect(parseTelegramCommand(" /stop@agentware_bot ")).toBe("stop");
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
});
