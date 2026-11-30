import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CalendarEventRecord } from "../shared/types.js";
import { haltAll } from "./control.js";
import {
  countOutboxMessages,
  dashboardState,
  formatRunTrace,
  getAuditEvents,
  getRun,
  resetJudgeDataForTests,
  verifyAuditChain
} from "./db.js";
import { seededExtractor } from "./extractor.js";
import { OllamaExtractor } from "./ollama.js";
import type { MailToolAction, ToolAdapter } from "./tool-adapters.js";
import { startRun } from "./workflow.js";

const terminal = new Set(["completed", "blocked", "cancelled", "failed"]);
const timeoutMs = Number(process.env.SCENARIO_MODEL_TIMEOUT_MS ?? 120_000);
const traceDirectory = resolve("traces");

async function waitForRun(runId: string, statuses: Set<string>, timeout: number) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const run = getRun(runId);
    if (run && statuses.has(run.status)) return run;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Run ${runId} did not reach ${[...statuses].join(", ")}`);
}

async function waitForAuditEvent(runId: string, type: string, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (getAuditEvents(runId).some((event) => event.type === type)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Run ${runId} did not record ${type}`);
}

function saveTrace(name: string, title: string, runId: string, assertions: string[]): string {
  if (!verifyAuditChain(runId)) throw new Error(`${title} audit chain did not verify`);
  const content = [
    title,
    `generated_at=${new Date().toISOString()}`,
    "connector_mode=mock-only (no external Gmail, Calendar or Telegram destination reachable)",
    ...assertions,
    "",
    formatRunTrace(runId),
    ""
  ].join("\n");
  writeFileSync(resolve(traceDirectory, name), content, "utf8");
  return content;
}

async function generateUnattendedTrace(): Promise<string> {
  await resetJudgeDataForTests();
  const extractor = new OllamaExtractor();
  const runId = startRun("autopilot", {
    extractor,
    extractionTimeoutMs: timeoutMs,
    stepDelayMs: 0
  });
  const run = await waitForRun(runId, terminal, timeoutMs + 15_000);
  if (run.status !== "completed") {
    throw new Error(`Unattended run ended with ${run.status}: ${run.error ?? run.currentStep}`);
  }
  const state = dashboardState();
  if (state.calendarEvents.length !== 1 || countOutboxMessages() !== 1) {
    throw new Error("Unattended run did not produce exactly one Calendar and one mail effect");
  }
  if (getAuditEvents(runId).some((event) => event.type.startsWith("approval."))) {
    throw new Error("Unattended run unexpectedly required human approval");
  }
  return saveTrace("unattended-run.txt", "Maverick judge trace: unattended inbox-to-result run", runId, [
    `model=${extractor.name}`,
    "human_steps=0",
    "calendar_effects=1",
    "mail_effects=1",
    "authorization=standing_rule"
  ]);
}

async function generateKillSwitchTrace(): Promise<string> {
  await resetJudgeDataForTests();
  let signalToolStarted!: () => void;
  const toolStarted = new Promise<void>((resolvePromise) => {
    signalToolStarted = resolvePromise;
  });
  let requestAborted = false;
  const adapter: ToolAdapter = {
    name: "mock",
    async upsertCalendar(_event: CalendarEventRecord, signal?: AbortSignal) {
      signalToolStarted();
      return new Promise((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            requestAborted = true;
            reject(new DOMException("cancelled by judge kill switch", "AbortError"));
          },
          { once: true }
        );
      });
    },
    async verifyCalendar() {
      throw new Error("Calendar verification must not run after cancellation");
    },
    async sendMail(_action: MailToolAction) {
      throw new Error("Mail must not run after cancellation");
    },
    async verifyMail() {
      throw new Error("Mail verification must not run after cancellation");
    }
  };
  const runId = startRun("reschedule", {
    extractor: seededExtractor,
    toolAdapter: adapter,
    extractionTimeoutMs: 1_000,
    stepDelayMs: 0
  });
  await toolStarted;
  const cancelledCount = haltAll("judge-kill-switch");
  const run = await waitForRun(runId, terminal, 2_000);
  if (run.status !== "cancelled" || !requestAborted) {
    throw new Error("Kill switch did not abort the in-flight tool request");
  }
  await waitForAuditEvent(runId, "run.cancelled", 2_000);
  if (dashboardState().calendarEvents.length || countOutboxMessages()) {
    throw new Error("A protected effect escaped after the kill switch");
  }
  return saveTrace("kill-switch-run.txt", "Maverick judge trace: in-flight kill switch", runId, [
    `active_runs_cancelled=${cancelledCount}`,
    "provider_request_aborted=true",
    "calendar_effects=0",
    "mail_effects=0",
    "future_actions_halted=true"
  ]);
}

async function main(): Promise<void> {
  mkdirSync(traceDirectory, { recursive: true });
  const unattended = await generateUnattendedTrace();
  const killed = await generateKillSwitchTrace();
  process.stdout.write(`${unattended}\n${killed}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

