import { beforeEach, describe, expect, it } from "vitest";
import { dashboardState, resetJudgeDataForTests, setHalted } from "./db.js";
import { approveContract, startRun } from "./workflow.js";

async function waitForRun(runId: string, statuses: string[], timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const run = dashboardState().runs.find((candidate) => candidate.id === runId);
    if (run && statuses.includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Run ${runId} did not reach ${statuses.join(", ")}`);
}

describe("bounded inbox workflow", () => {
  beforeEach(() => resetJudgeDataForTests());

  it("completes a pre-authorized deterministic workflow unattended", async () => {
    const runId = startRun("autopilot");
    const run = await waitForRun(runId, ["completed"]);
    expect(run.result).toMatchObject({ calendarUpdated: true, messageSent: true });
    expect(dashboardState().calendarEvents).toHaveLength(1);
  });

  it("collapses duplicate calendar and mail effects across separate runs", async () => {
    const firstId = startRun("autopilot");
    await waitForRun(firstId, ["completed"]);
    const secondId = startRun("autopilot");
    const second = await waitForRun(secondId, ["completed"]);
    expect(second.result).toMatchObject({ calendarUpdated: true, messageSent: false });
    expect(dashboardState().calendarEvents).toHaveLength(1);
  });

  it("blocks hostile email before any protected tool effect", async () => {
    const runId = startRun("hostile");
    const run = await waitForRun(runId, ["blocked"]);
    expect(run.currentStep).toBe("Blocked by policy");
    expect(dashboardState().calendarEvents).toHaveLength(0);
    expect(dashboardState().events.some((event) => event.runId === runId && event.type === "run.blocked")).toBe(true);
  });

  it("requires the exact contract hash for a free-form email", async () => {
    const runId = startRun("reschedule");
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
    const runId = startRun("reschedule");
    await new Promise((resolve) => setTimeout(resolve, 120));
    setHalted(true);
    const run = await waitForRun(runId, ["cancelled"]);
    expect(run.status).toBe("cancelled");
    expect(dashboardState().halted).toBe(true);
    expect(dashboardState().calendarEvents).toHaveLength(0);
  });
});
