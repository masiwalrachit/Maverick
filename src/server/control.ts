import { appendAudit, dashboardState, setHalted } from "./db.js";
import { abortAllRunCancellations } from "./run-cancellation.js";

export function haltAll(actor: string): number {
  const activeRuns = dashboardState().runs.filter((run) => ["queued", "running", "waiting_approval"].includes(run.status));
  for (const run of activeRuns) appendAudit(run.id, "control.kill", { actor, scope: "global" });
  abortAllRunCancellations(`Global kill switch activated by ${actor}`);
  setHalted(true);
  return activeRuns.length;
}
