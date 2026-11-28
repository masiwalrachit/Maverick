import { runGmailInboxPolling, TelegramBotApi, TelegramController, runTelegramPolling } from "./telegram.js";

const token = process.env.TELEGRAM_BOT_TOKEN;
const ownerChatId = process.env.TELEGRAM_OWNER_CHAT_ID;
const ownerUserId = process.env.TELEGRAM_OWNER_USER_ID;
if (!token || !ownerChatId || !ownerUserId) {
  throw new Error("TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_CHAT_ID, and TELEGRAM_OWNER_USER_ID are required");
}

const abortController = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => abortController.abort());
}

const transport = new TelegramBotApi(token);
const controller = new TelegramController(transport, ownerChatId, ownerUserId);
console.log("AgentWare Telegram owner channel is running");
const recovered = await controller.recoverPendingApprovals();
if (recovered > 0) console.log(`Restored ${recovered} pending Telegram approval${recovered === 1 ? "" : "s"}`);
await Promise.all([
  runTelegramPolling(transport, controller, abortController.signal),
  runGmailInboxPolling(controller, abortController.signal)
]);
