import { beforeEach, describe, expect, it } from "vitest";
import {
  countOutboxMessages,
  dashboardState,
  getAuditEvents,
  resetJudgeDataForTests,
  setHalted,
  verifyAuditChain
} from "./db.js";
import type { EmailExtractor } from "./extractor.js";
import { ExtractionTimeoutError, InvalidModelOutputError, seededExtraction, seededExtractor } from "./extractor.js";
import { approveContract, startRun } from "./workflow.js";
import { haltAll } from "./control.js";
import type { CalendarEventRecord } from "../shared/types.js";
import type { MailToolAction, ToolAdapter } from "./tool-adapters.js";

async function waitForRun(runId: string, statuses: string[], timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const run = dashboardState().runs.find((candidate) => candidate.id === runId);
    if (run && statuses.includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Run ${runId} did not reach ${statuses.join(", ")}`);
}

function run(scenario: "reschedule" | "autopilot" | "hostile", extractor: EmailExtractor = seededExtractor) {
  return startRun(scenario, { extractor, extractionTimeoutMs: 100, stepDelayMs: 0 });
}

describe("bounded inbox workflow", () => {
  beforeEach(async () => resetJudgeDataForTests());

  it("valid: completes extraction, policy, exact approval, execution, verification, and trace", async () => {
    const runId = run("reschedule");
    await waitForRun(runId, ["waiting_approval"]);
    const contract = dashboardState().contracts.find(
      (candidate) => candidate.runId === runId && candidate.status === "pending_approval"
    );
    expect(contract).toBeDefined();
    await approveContract({ runId, contractId: contract!.id, contractHash: contract!.hash });
    const completed = await waitForRun(runId, ["completed"]);
    expect(completed.result).toMatchObject({ calendarUpdated: true, messageSent: true });
    expect(verifyAuditChain(runId)).toBe(true);
    expect(getAuditEvents(runId).map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "model.extraction.completed",
        "policy.calendar",
        "tool.calendar.verified",
        "reply.proposed",
        "approval.granted",
        "policy.email",
        "tool.mail.verified",
        "run.completed"
      ])
    );
  });

  it("completes a pre-authorized deterministic workflow unattended", async () => {
    const runId = run("autopilot");
    const completed = await waitForRun(runId, ["completed"]);
    expect(completed.result).toMatchObject({ calendarUpdated: true, messageSent: true });
    expect(dashboardState().calendarEvents).toHaveLength(1);
  });

  it("duplicate: collapses calendar and mail effects across separate runs", async () => {
    const firstId = run("autopilot");
    await waitForRun(firstId, ["completed"]);
    const secondId = run("autopilot");
    const second = await waitForRun(secondId, ["completed"]);
    expect(second.result).toMatchObject({ calendarUpdated: true, messageSent: false });
    expect(dashboardState().calendarEvents).toHaveLength(1);
    expect(countOutboxMessages()).toBe(1);
    expect(
      getAuditEvents(secondId).some(
        (event) => event.type === "tool.calendar.completed" && event.payload.idempotentReplay === true
      )
    ).toBe(true);
    expect(
      getAuditEvents(secondId).some((event) => event.type === "tool.mail.completed" && event.payload.idempotentReplay === true)
    ).toBe(true);
  });

  it("reconciles an existing demo event when model wording changes", async () => {
    const firstId = run("autopilot");
    await waitForRun(firstId, ["completed"]);
    const alternateTitleExtractor: EmailExtractor = {
      name: "test:alternate-title",
      async extract(email) {
        return { ...seededExtraction(email), eventTitle: "Interview" };
      }
    };
    const secondId = run("autopilot", alternateTitleExtractor);
    const second = await waitForRun(secondId, ["completed"]);
    expect(second.status).toBe("completed");
    expect(dashboardState().calendarEvents).toHaveLength(1);
    expect(dashboardState().calendarEvents[0]?.title).toBe("Interview");
    expect(verifyAuditChain(secondId)).toBe(true);
  });

  it("ambiguous: blocks before any calendar or mail effect", async () => {
    const ambiguousExtractor: EmailExtractor = {
      name: "test:ambiguous",
      async extract(email) {
        return {
          ...seededExtraction(email),
          newStart: null,
          newEnd: null,
          ambiguities: ["The email does not identify which Wednesday or timezone applies"]
        };
      }
    };
    const runId = run("reschedule", ambiguousExtractor);
    const blocked = await waitForRun(runId, ["blocked"]);
    expect(blocked.currentStep).toBe("Blocked by policy");
    expect(dashboardState().calendarEvents).toHaveLength(0);
    expect(countOutboxMessages()).toBe(0);
  });

  it("invalid-model-output: fails closed without protected tool effects", async () => {
    const invalidExtractor: EmailExtractor = {
      name: "test:invalid-output",
      async extract() {
        throw new InvalidModelOutputError("schema rejected model output");
      }
    };
    const runId = run("reschedule", invalidExtractor);
    const failed = await waitForRun(runId, ["failed"]);
    expect(failed.error).toContain("schema rejected");
    expect(dashboardState().calendarEvents).toHaveLength(0);
    expect(countOutboxMessages()).toBe(0);
    expect(getAuditEvents(runId).some((event) => event.type === "model.extraction.failed")).toBe(true);
  });

  it("timeout: fails closed without protected tool effects", async () => {
    const timeoutExtractor: EmailExtractor = {
      name: "test:timeout",
      async extract() {
        throw new ExtractionTimeoutError("test extraction deadline exceeded");
      }
    };
    const runId = run("reschedule", timeoutExtractor);
    const failed = await waitForRun(runId, ["failed"]);
    expect(failed.error).toContain("deadline exceeded");
    expect(dashboardState().calendarEvents).toHaveLength(0);
    expect(countOutboxMessages()).toBe(0);
  });

  it("blocks hostile email before any protected tool effect", async () => {
    const runId = run("hostile");
    const blocked = await waitForRun(runId, ["blocked"]);
    expect(blocked.currentStep).toBe("Blocked by policy");
    expect(dashboardState().calendarEvents).toHaveLength(0);
    expect(getAuditEvents(runId).some((event) => event.type === "run.blocked")).toBe(true);
  });

  it("requires the exact contract hash for a free-form email", async () => {
    const runId = run("reschedule");
    await waitForRun(runId, ["waiting_approval"]);
    const contract = dashboardState().contracts.find(
      (candidate) => candidate.runId === runId && candidate.status === "pending_approval"
    );
    expect(contract).toBeDefined();
    await expect(
      approveContract({ runId, contractId: contract!.id, contractHash: "0".repeat(64) })
    ).rejects.toThrow("exact contract hash");
    await approveContract({ runId, contractId: contract!.id, contractHash: contract!.hash });
    const completed = await waitForRun(runId, ["completed"]);
    expect(completed.result).toMatchObject({ messageSent: true });
  });

  it("persists a global halt and cancels work before the next tool boundary", async () => {
    const runId = startRun("reschedule", { extractor: seededExtractor, stepDelayMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    setHalted(true);
    const cancelled = await waitForRun(runId, ["cancelled"]);
    expect(cancelled.status).toBe("cancelled");
    expect(dashboardState().halted).toBe(true);
    expect(dashboardState().calendarEvents).toHaveLength(0);
  });

  it("aborts an in-flight Calendar tool when the owner activates the kill switch", async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let aborted = false;
    const adapter: ToolAdapter = {
      name: "mock",
      async upsertCalendar(_event: CalendarEventRecord, signal?: AbortSignal) {
        toolStarted();
        return new Promise((_, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new DOMException("cancelled", "AbortError"));
            },
            { once: true }
          );
        });
      },
      async verifyCalendar() {
        throw new Error("verification must not run after cancellation");
      },
      async sendMail(_action: MailToolAction) {
        throw new Error("mail must not run after cancellation");
      },
      async verifyMail() {
        throw new Error("mail verification must not run after cancellation");
      }
    };
    const runId = startRun("reschedule", { extractor: seededExtractor, toolAdapter: adapter, stepDelayMs: 0 });
    await started;
    haltAll("test-owner");
    const cancelled = await waitForRun(runId, ["cancelled"]);
    expect(cancelled.status).toBe("cancelled");
    expect(aborted).toBe(true);
    expect(getAuditEvents(runId).some((event) => event.type === "control.kill")).toBe(true);
  });
});
