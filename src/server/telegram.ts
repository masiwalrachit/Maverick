import { haltAll } from "./control.js";
import {
  confirmResume,
  claimGmailNotification,
  dashboardState,
  getRun,
  getPendingApprovalRunIds,
  getTelegramUpdateOffset,
  isHalted,
  markTelegramContractNotified,
  requestResumeConfirmation,
  setTelegramUpdateOffset,
  updateGmailNotification
} from "./db.js";
import { approveContract, rejectContract, startRun } from "./workflow.js";
import { cleanBoundedEmailContent, EmailBodyTooLargeError, GoogleWorkspaceAdapter } from "./google-workspace.js";
import type { InboundEmail } from "./email.js";
import { isSenderAllowlisted } from "./policy.js";
import type { ToolAdapter } from "./tool-adapters.js";
import {
  forcedNotificationReason,
  formatEmailNotification,
  OllamaEmailNotificationClassifier,
  safeNotificationFallback,
  type EmailNotificationClassifier,
  type EmailNotificationView
} from "./email-notification.js";
import {
  OllamaConversationParser,
  approveOwnerCalendarReschedule,
  startOwnerCalendarCreate,
  startOwnerCalendarReschedule,
  startOwnerEmailDraft,
  type ConversationParser
} from "./conversation.js";

interface TelegramChat {
  id: number;
}

interface TelegramUser {
  id: number;
}

interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export interface TelegramTransport {
  getUpdates(offset: number, signal: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(chatId: string, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text: string): Promise<void>;
}

export interface GmailInboxSource extends ToolAdapter {
  listMessages(query?: string, limit?: number): Promise<Array<{ id: string; sender: string; subject: string }>>;
  readInboundEmail(messageId: string): Promise<InboundEmail>;
  readInboundEmailNotificationView(messageId: string): Promise<EmailNotificationView>;
}

interface TelegramApiEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

export class TelegramBotApi implements TelegramTransport {
  private readonly endpoint: string;

  constructor(token: string) {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error("TELEGRAM_BOT_TOKEN has an invalid format");
    this.endpoint = `https://api.telegram.org/bot${token}`;
  }

  private async call<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.endpoint}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal
    });
    const payload = (await response.json()) as TelegramApiEnvelope<T>;
    if (!response.ok || !payload.ok || payload.result === undefined) {
      throw new Error(`Telegram ${method} failed: ${payload.description ?? `HTTP ${response.status}`}`);
    }
    return payload.result;
  }

  getUpdates(offset: number, signal: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>(
      "getUpdates",
      { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
      signal
    );
  }

  async sendMessage(chatId: string, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void> {
    await this.call("sendMessage", {
      chat_id: chatId,
      text: text.slice(0, 4096),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });
  }

  async answerCallbackQuery(callbackQueryId: string, text: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text: text.slice(0, 200) });
  }
}

export type TelegramCommand = "stop" | "resume" | "status" | "demo" | "help";

export function parseTelegramCommand(text: string | undefined): TelegramCommand | null {
  if (!text) return null;
  const normalized = text.trim().toLowerCase();
  if (normalized === "stop") return "stop";
  const first = normalized.split(/\s+/, 1)[0].split("@", 1)[0];
  if (first === "/stop") return "stop";
  if (first === "/resume") return "resume";
  if (first === "/status") return "status";
  if (first === "/demo" || first === "/run") return "demo";
  if (first === "/start" || first === "/help") return "help";
  return null;
}

export class TelegramController {
  constructor(
    private readonly transport: TelegramTransport,
    private readonly ownerChatId: string,
    private readonly ownerUserId: string = ownerChatId,
    private readonly googleRunStarter: (email: InboundEmail, adapter: ToolAdapter) => string = (email, adapter) =>
      startRun("reschedule", { inboundEmail: email, toolAdapter: adapter }),
    private readonly conversationParser: ConversationParser = new OllamaConversationParser(),
    private readonly notificationClassifier: EmailNotificationClassifier = new OllamaEmailNotificationClassifier()
  ) {}

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.message) {
      const chatId = String(update.message.chat.id);
      const userId = update.message.from ? String(update.message.from.id) : "";
      if (chatId !== this.ownerChatId || userId !== this.ownerUserId) return;
      const googleList = /^\/google-list(?:@[A-Za-z0-9_]+)?$/i.test(update.message.text?.trim() ?? "");
      const googleRun = /^\/google(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]+)$/i.exec(update.message.text?.trim() ?? "");
      if (googleList || googleRun) {
        try {
          const adapter = new GoogleWorkspaceAdapter();
          if (googleList) {
            const messages = await adapter.listMessages();
            await this.transport.sendMessage(
              this.ownerChatId,
              messages.length
                ? ["Recent matching Gmail messages:", ...messages.map((item) => `${item.id} — ${item.sender} — ${item.subject}`)].join("\n")
                : "No Gmail messages matched the configured query."
            );
          } else {
            const inboundEmail = await adapter.readInboundEmail(googleRun![1]);
            const runId = startRun("reschedule", { inboundEmail, toolAdapter: adapter });
            await this.transport.sendMessage(
              this.ownerChatId,
              `Started real Google run ${runId.slice(0, 8)}. Calendar policy and exact Gmail approval remain enforced.`
            );
            void this.watchRun(runId);
          }
        } catch (error) {
          await this.transport.sendMessage(
            this.ownerChatId,
            `Google action failed closed: ${error instanceof Error ? error.message : "unknown error"}`
          );
        }
        return;
      }
      const command = parseTelegramCommand(update.message.text);
      if (!command) {
        await this.handleConversation(update.message.text?.trim() ?? "", update.message.message_id);
        return;
      }
      await this.handleCommand(command);
      return;
    }

    const callback = update.callback_query;
    if (!callback) return;
    const chatId = callback.message ? String(callback.message.chat.id) : "";
    const userId = String(callback.from.id);
    if (chatId !== this.ownerChatId || userId !== this.ownerUserId) {
      await this.transport.answerCallbackQuery(callback.id, "Not authorized");
      return;
    }
    await this.handleCallback(callback);
  }

  async recoverPendingApprovals(): Promise<number> {
    const runIds = getPendingApprovalRunIds();
    for (const runId of runIds) await this.watchRun(runId);
    return runIds.length;
  }

  private async handleConversation(text: string, messageId: number): Promise<void> {
    if (!text) return this.sendHelp();
    if (isHalted()) {
      await this.transport.sendMessage(this.ownerChatId, "Execution is halted. Use /resume and confirm before requesting actions.");
      return;
    }
    await this.transport.sendMessage(this.ownerChatId, "Understanding your request locally…");
    try {
      const intent = await this.conversationParser.parse(text);
      const sourceMessageId = `telegram:${this.ownerChatId}:${messageId}`;
      if (intent.intent === "draft_email") {
        const runId = startOwnerEmailDraft(intent, sourceMessageId);
        void this.watchRun(runId);
        return;
      }
      if (intent.intent === "create_calendar_event") {
        const adapter = new GoogleWorkspaceAdapter();
        const runId = await startOwnerCalendarCreate(intent, sourceMessageId, adapter);
        const run = getRun(runId);
        if (run?.status === "completed") {
          const result = run.result as { title?: string; startsAt?: string; endsAt?: string } | null;
          await this.transport.sendMessage(
            this.ownerChatId,
            `Calendar updated and verified: ${result?.title ?? "event"}\n${result?.startsAt ?? ""} → ${result?.endsAt ?? ""}`
          );
        } else {
          await this.transport.sendMessage(this.ownerChatId, `Calendar action failed closed: ${run?.error ?? "unknown failure"}`);
        }
        return;
      }
      if (intent.intent === "reschedule_calendar_event") {
        const adapter = new GoogleWorkspaceAdapter();
        const runId = await startOwnerCalendarReschedule(intent, sourceMessageId, adapter);
        void this.watchRun(runId);
        return;
      }
      if (intent.intent === "list_calendar") {
        const events = await new GoogleWorkspaceAdapter().listUpcomingCalendar(10);
        await this.transport.sendMessage(
          this.ownerChatId,
          events.length
            ? [
                "Upcoming calendar events:",
                ...events.map((event) => `${event.title}\n${event.startsAt} → ${event.endsAt}`)
              ].join("\n\n")
            : "No upcoming timed events were found."
        );
        return;
      }
      await this.transport.sendMessage(
        this.ownerChatId,
        intent.ambiguities.length ? `I need clarification: ${intent.ambiguities[0]}` : "I can draft email, create calendar events, or list upcoming events."
      );
    } catch (error) {
      await this.transport.sendMessage(
        this.ownerChatId,
        `Request stopped safely: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  }

  async scanGmailInbox(adapter: GmailInboxSource = new GoogleWorkspaceAdapter()): Promise<void> {
    const messages = await adapter.listMessages(undefined, 20);
    for (const message of [...messages].reverse()) {
      if (!claimGmailNotification(message.id)) continue;
      try {
        const inboundEmail = await adapter.readInboundEmail(message.id);
        if (!inboundEmail.authenticated || !isSenderAllowlisted(inboundEmail.sender, inboundEmail.senderDomain)) {
          updateGmailNotification(message.id, "ignored");
          continue;
        }
        const summary = cleanBoundedEmailContent(inboundEmail.body).replace(/\s+/g, " ").trim().slice(0, 280);
        await this.transport.sendMessage(
          this.ownerChatId,
          [
            `New email from ${inboundEmail.sender}`,
            `Subject: ${inboundEmail.subject}`,
            `Summary: ${summary}${inboundEmail.body.replace(/\s+/g, " ").trim().length > 280 ? "…" : ""}`,
            "Importance: high — authenticated allowlisted message with a possible action",
            `Open mail: ${inboundEmail.sourceLink}`,
            "I’m checking the calendar and preparing an exact reply for your approval."
          ].join("\n")
        );
        const runId = this.googleRunStarter(inboundEmail, adapter);
        updateGmailNotification(message.id, "started", runId);
        void this.watchRun(runId);
      } catch (error) {
        if (error instanceof EmailBodyTooLargeError) {
          await this.handleLargeEmailNotification(message, adapter);
          continue;
        }
        updateGmailNotification(message.id, "failed");
        await this.transport.sendMessage(
          this.ownerChatId,
          `New mail was detected but processing failed closed: ${error instanceof Error ? error.message : "unknown error"}`
        );
      }
    }
  }

  private async handleLargeEmailNotification(
    message: { id: string; sender: string; subject: string },
    adapter: GmailInboxSource
  ): Promise<void> {
    let view: EmailNotificationView = {
      messageId: message.id,
      sender: message.sender,
      subject: message.subject,
      sourceLink: `https://mail.google.com/mail/u/0/#inbox/${message.id}`,
      authenticated: false,
      boundedContent: "This large email requires review in Gmail.",
      partial: true
    };
    try {
      view = await adapter.readInboundEmailNotificationView(message.id);
      const decision = await this.notificationClassifier.classify(view);
      const forcedReason = forcedNotificationReason(view);
      updateGmailNotification(message.id, "ignored");
      if (forcedReason || decision.notifyUser) {
        await this.transport.sendMessage(this.ownerChatId, formatEmailNotification(view, decision, forcedReason));
      }
    } catch (error) {
      updateGmailNotification(message.id, "ignored");
      const fallback = safeNotificationFallback(
        view,
        "Automatic notification classification was unavailable; review recommended."
      );
      await this.transport.sendMessage(this.ownerChatId, formatEmailNotification(view, fallback, null));
    }
  }

  private async handleCommand(command: TelegramCommand): Promise<void> {
    if (command === "stop") {
      const cancelled = haltAll("telegram-owner");
      await this.transport.sendMessage(
        this.ownerChatId,
        `Execution halted persistently. ${cancelled} active run${cancelled === 1 ? " was" : "s were"} cancelled. New runs and retries remain blocked until a separately confirmed resume.`
      );
      return;
    }

    if (command === "resume") {
      if (!isHalted()) {
        await this.transport.sendMessage(this.ownerChatId, "Execution is already enabled.");
        return;
      }
      const token = requestResumeConfirmation(`telegram:${this.ownerChatId}`);
      await this.transport.sendMessage(
        this.ownerChatId,
        "Execution is still halted. Confirm below within five minutes to allow new and retried tool actions.",
        { inline_keyboard: [[{ text: "Confirm resume", callback_data: `resume:${token}` }]] }
      );
      return;
    }

    if (command === "status") {
      const state = dashboardState();
      const active = state.runs.filter((run) => ["queued", "running", "waiting_approval"].includes(run.status)).length;
      await this.transport.sendMessage(
        this.ownerChatId,
        `AgentWare is ${state.halted ? "HALTED" : "ready"}. Active runs: ${active}. Recent runs: ${state.runs.length}.`
      );
      return;
    }

    if (command === "demo") {
      const runId = startRun("reschedule");
      await this.transport.sendMessage(this.ownerChatId, `Started reviewed inbox run ${runId.slice(0, 8)}. I will return with the exact proposal.`);
      void this.watchRun(runId);
      return;
    }

    await this.sendHelp();
  }

  private async handleCallback(callback: TelegramCallbackQuery): Promise<void> {
    const data = callback.data ?? "";
    if (data === "stop:all") {
      const cancelled = haltAll("telegram-owner");
      await this.transport.answerCallbackQuery(callback.id, "Execution halted");
      await this.transport.sendMessage(
        this.ownerChatId,
        `Execution halted persistently. ${cancelled} active run${cancelled === 1 ? " was" : "s were"} cancelled.`
      );
      return;
    }
    if (data.startsWith("resume:")) {
      const token = data.slice("resume:".length);
      const resumed = confirmResume(`telegram:${this.ownerChatId}`, token);
      await this.transport.answerCallbackQuery(callback.id, resumed ? "Execution resumed" : "Confirmation expired or invalid");
      await this.transport.sendMessage(
        this.ownerChatId,
        resumed ? "Execution resumed. New and retried actions are enabled." : "Resume was not confirmed. Execution remains halted."
      );
      return;
    }

    const rejection = /^(reject|edit):([0-9a-f-]{36}):([a-f0-9]{12})$/.exec(data);
    if (rejection) {
      const [, action, contractId, hashPrefix] = rejection;
      const contract = dashboardState().contracts.find((candidate) => candidate.id === contractId);
      if (!contract || contract.status !== "pending_approval" || !contract.hash.startsWith(hashPrefix)) {
        await this.transport.answerCallbackQuery(callback.id, "Decision no longer matches the pending draft");
        return;
      }
      rejectContract({
        runId: contract.runId,
        contractId: contract.id,
        contractHash: contract.hash,
        reason: action === "edit" ? "edit_requested" : "rejected"
      });
      await this.transport.answerCallbackQuery(callback.id, action === "edit" ? "Draft closed for editing" : "Draft rejected");
      await this.transport.sendMessage(
        this.ownerChatId,
        action === "edit"
          ? "The old draft is cancelled. Send the revised situation or wording as a new message."
          : "Draft rejected. Nothing was sent."
      );
      return;
    }

    const calendarApproval = /^calapprove:([0-9a-f-]{36}):([a-f0-9]{12})$/.exec(data);
    if (calendarApproval) {
      const [, contractId, hashPrefix] = calendarApproval;
      const contract = dashboardState().contracts.find((candidate) => candidate.id === contractId);
      if (!contract || contract.kind !== "calendar_update" || contract.status !== "pending_approval" || !contract.hash.startsWith(hashPrefix)) {
        await this.transport.answerCallbackQuery(callback.id, "Approval no longer matches the pending Calendar change");
        return;
      }
      try {
        await approveOwnerCalendarReschedule(
          { runId: contract.runId, contractId: contract.id, contractHash: contract.hash },
          new GoogleWorkspaceAdapter()
        );
        await this.transport.answerCallbackQuery(callback.id, "Calendar change approved");
        await this.transport.sendMessage(this.ownerChatId, "Calendar change completed and verified.");
      } catch (error) {
        await this.transport.answerCallbackQuery(callback.id, "Calendar change failed closed");
        await this.transport.sendMessage(
          this.ownerChatId,
          `Calendar change failed closed: ${error instanceof Error ? error.message : "unknown error"}`
        );
      }
      return;
    }

    const approval = /^approve:([0-9a-f-]{36}):([a-f0-9]{12})$/.exec(data);
    if (!approval) {
      await this.transport.answerCallbackQuery(callback.id, "Unknown or expired action");
      return;
    }
    const [, contractId, hashPrefix] = approval;
    const contract = dashboardState().contracts.find((candidate) => candidate.id === contractId);
    if (!contract || contract.status !== "pending_approval" || !contract.hash.startsWith(hashPrefix)) {
      await this.transport.answerCallbackQuery(callback.id, "Approval no longer matches the pending message");
      return;
    }
    await approveContract({
      runId: contract.runId,
      contractId: contract.id,
      contractHash: contract.hash,
      approver: `telegram-owner:${this.ownerChatId}`
    });
    await this.transport.answerCallbackQuery(callback.id, "Exact message approved");
    await this.transport.sendMessage(this.ownerChatId, `Approved and executed contract ${contract.hash.slice(0, 12)}…`);
  }

  async watchRun(runId: string): Promise<void> {
    const deadline = Date.now() + 135_000;
    while (Date.now() < deadline) {
      const run = getRun(runId);
      if (!run) return;
      if (run.status === "waiting_approval") {
        const contract = dashboardState().contracts.find(
          (candidate) => candidate.runId === runId && candidate.status === "pending_approval"
        );
        if (!contract) throw new Error("Run is waiting for approval without a pending contract");
        const calendarExact = contract.exact as {
          tool?: string;
          title?: string;
          before?: { startsAt?: string; endsAt?: string };
          after?: { startsAt?: string; endsAt?: string };
        };
        if (contract.kind === "calendar_update" && calendarExact.tool === "calendar.reschedule") {
          await this.transport.sendMessage(
            this.ownerChatId,
            [
              "Approval required for this exact Calendar change:",
              `Event: ${calendarExact.title ?? ""}`,
              `Before: ${calendarExact.before?.startsAt ?? ""} → ${calendarExact.before?.endsAt ?? ""}`,
              `After: ${calendarExact.after?.startsAt ?? ""} → ${calendarExact.after?.endsAt ?? ""}`,
              "",
              `Contract: ${contract.hash}`
            ].join("\n"),
            {
              inline_keyboard: [
                [{ text: "Approve exact change", callback_data: `calapprove:${contract.id}:${contract.hash.slice(0, 12)}` }],
                [
                  { text: "Edit request", callback_data: `edit:${contract.id}:${contract.hash.slice(0, 12)}` },
                  { text: "Reject", callback_data: `reject:${contract.id}:${contract.hash.slice(0, 12)}` }
                ],
                [{ text: "Stop everything", callback_data: "stop:all" }]
              ]
            }
          );
          markTelegramContractNotified(contract.id, this.ownerChatId);
          return;
        }
        const exact = contract.exact as { to?: string[]; subject?: string; body?: string };
        const message = [
          "Approval required for this exact email:",
          `To: ${(exact.to ?? []).join(", ")}`,
          `Subject: ${exact.subject ?? ""}`,
          "",
          (exact.body ?? "").slice(0, 1800),
          "",
          `Contract: ${contract.hash}`
        ].join("\n");
        await this.transport.sendMessage(this.ownerChatId, message, {
          inline_keyboard: [
            [{ text: "Approve exact email", callback_data: `approve:${contract.id}:${contract.hash.slice(0, 12)}` }],
            [
              { text: "Edit draft", callback_data: `edit:${contract.id}:${contract.hash.slice(0, 12)}` },
              { text: "Reject", callback_data: `reject:${contract.id}:${contract.hash.slice(0, 12)}` }
            ],
            [{ text: "Stop everything", callback_data: "stop:all" }]
          ]
        });
        markTelegramContractNotified(contract.id, this.ownerChatId);
        return;
      }
      if (["completed", "blocked", "cancelled", "failed"].includes(run.status)) {
        await this.transport.sendMessage(this.ownerChatId, `Run ${run.id.slice(0, 8)} finished with status: ${run.status}.`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await this.transport.sendMessage(this.ownerChatId, `Run ${runId.slice(0, 8)} is still processing. Use /status to check it.`);
  }

  private sendHelp(): Promise<void> {
    return this.transport.sendMessage(
      this.ownerChatId,
      [
        "AgentWare owner controls:",
        "/demo — run the seeded inbox workflow",
        "/google-list — list recent matching Gmail messages",
        "/google MESSAGE_ID — run the real Gmail and Calendar workflow",
        "/status — inspect execution state",
        "Or ask naturally: draft an email, create or reschedule a calendar event, or show upcoming events.",
        "stop or /stop — persistently halt all actions",
        "/resume — request a separate resume confirmation"
      ].join("\n")
    );
  }
}

export async function runTelegramPolling(
  transport: TelegramTransport,
  controller: TelegramController,
  signal: AbortSignal
): Promise<void> {
  let retryDelayMs = 1_000;
  while (!signal.aborted) {
    try {
      const updates = await transport.getUpdates(getTelegramUpdateOffset(), signal);
      for (const update of updates.sort((left, right) => left.update_id - right.update_id)) {
        setTelegramUpdateOffset(update.update_id + 1);
        void controller.handleUpdate(update).catch((error) => {
          console.error(`Telegram update ${update.update_id} failed: ${error instanceof Error ? error.message : "unknown error"}`);
        });
      }
      retryDelayMs = 1_000;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
      console.error(`Telegram polling error: ${error instanceof Error ? error.message : "unknown error"}`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      retryDelayMs = Math.min(retryDelayMs * 2, 15_000);
    }
  }
}

export async function runGmailInboxPolling(
  controller: TelegramController,
  signal: AbortSignal,
  adapter: GmailInboxSource = new GoogleWorkspaceAdapter(),
  intervalMs = Number(process.env.AGENTWARE_GMAIL_POLL_INTERVAL_MS ?? 15_000)
): Promise<void> {
  const boundedIntervalMs = Math.min(Math.max(intervalMs, 5_000), 5 * 60_000);
  while (!signal.aborted) {
    try {
      await controller.scanGmailInbox(adapter);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
      console.error(`Gmail polling error: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, boundedIntervalMs);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
