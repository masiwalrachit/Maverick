import { dashboardState, formatRunTrace, getRun, verifyAuditChain } from "./db.js";
import { OllamaExtractor } from "./ollama.js";
import { approveContract, startRun } from "./workflow.js";

const terminalStatuses = new Set(["completed", "blocked", "cancelled", "failed"]);

async function waitForRun(runId: string, accepted: Set<string>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = getRun(runId);
    if (run && accepted.has(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Run ${runId} did not reach ${[...accepted].join(", ")} within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  const extractor = new OllamaExtractor();
  const modelTimeoutMs = Number(process.env.SCENARIO_MODEL_TIMEOUT_MS ?? 120_000);
  console.log(`Starting reviewed scenario with ${extractor.name}`);

  const runId = startRun("reschedule", {
    extractor,
    extractionTimeoutMs: modelTimeoutMs,
    stepDelayMs: 25
  });

  let run = await waitForRun(runId, new Set(["waiting_approval", ...terminalStatuses]), modelTimeoutMs + 15_000);
  if (run.status === "waiting_approval") {
    const contract = dashboardState().contracts.find(
      (candidate) => candidate.runId === runId && candidate.status === "pending_approval"
    );
    if (!contract) throw new Error("Workflow requested approval without a pending action contract");
    const exact = contract.exact as { to?: unknown; subject?: unknown; body?: unknown };
    console.log("\nExact message awaiting seeded operator approval:");
    console.log(JSON.stringify({ to: exact.to, subject: exact.subject, body: exact.body, contractHash: contract.hash }, null, 2));
    await approveContract({
      runId,
      contractId: contract.id,
      contractHash: contract.hash,
      approver: "seeded-cli-operator"
    });
    run = await waitForRun(runId, terminalStatuses, 15_000);
  }

  console.log(`\n${formatRunTrace(runId)}`);
  if (!verifyAuditChain(runId)) throw new Error("Audit chain verification failed");
  if (run.status !== "completed") {
    throw new Error(`Scenario failed closed with status=${run.status}: ${run.error ?? run.currentStep}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
