import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { dashboardState, formatRunTrace, getRun, verifyAuditChain } from "./db.js";
import { GoogleWorkspaceAdapter } from "./google-workspace.js";
import { OllamaExtractor } from "./ollama.js";
import { approveContract, startRun } from "./workflow.js";

const messageId = process.argv[2];
if (!messageId || !/^[A-Za-z0-9_-]+$/.test(messageId)) {
  throw new Error("Usage: npm run google:reviewed -- <gmail-message-id>");
}

async function waitForRun(runId: string, statuses: string[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = getRun(runId);
    if (run && statuses.includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Google run ${runId} timed out`);
}

const adapter = new GoogleWorkspaceAdapter();
const inboundEmail = await adapter.readInboundEmail(messageId);
const runId = startRun("reschedule", {
  extractor: new OllamaExtractor(),
  inboundEmail,
  toolAdapter: adapter,
  extractionTimeoutMs: Number(process.env.SCENARIO_MODEL_TIMEOUT_MS ?? 120_000),
  stepDelayMs: 25
});

let run = await waitForRun(runId, ["waiting_approval", "completed", "blocked", "cancelled", "failed"], 150_000);
if (run.status === "waiting_approval") {
  const contract = dashboardState().contracts.find(
    (candidate) => candidate.runId === runId && candidate.status === "pending_approval"
  );
  if (!contract) throw new Error("Run requested approval without a pending contract");
  const exact = contract.exact as { to?: unknown; subject?: unknown; body?: unknown };
  console.log("\nREAL GMAIL SEND — exact approval required:");
  console.log(JSON.stringify({ to: exact.to, subject: exact.subject, body: exact.body, contractHash: contract.hash }, null, 2));
  const terminal = createInterface({ input: stdin, output: stdout });
  const answer = await terminal.question('Type the exact word "APPROVE" to send this message through Gmail: ');
  terminal.close();
  if (answer !== "APPROVE") throw new Error("Approval was not granted; Gmail send remains blocked");
  await approveContract({
    runId,
    contractId: contract.id,
    contractHash: contract.hash,
    approver: "local-google-cli-owner"
  });
  run = await waitForRun(runId, ["completed", "cancelled", "failed"], 30_000);
}

console.log(`\n${formatRunTrace(runId)}`);
if (!verifyAuditChain(runId)) throw new Error("Audit chain verification failed");
if (run.status !== "completed") throw new Error(`Google workflow ended with status=${run.status}: ${run.error ?? run.currentStep}`);
