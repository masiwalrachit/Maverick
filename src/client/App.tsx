import { useCallback, useEffect, useMemo, useState } from "react";
import type { ActionContract, DashboardState, RunRecord, Scenario } from "../shared/types";

const EMPTY_STATE: DashboardState = {
  halted: false,
  runs: [],
  events: [],
  contracts: [],
  calendarEvents: []
};

let csrfToken: string | null = null;

async function initializeSession(): Promise<void> {
  const response = await fetch("/api/session", { credentials: "same-origin" });
  const payload = (await response.json()) as { csrfToken?: string; error?: string };
  if (!response.ok || !payload.csrfToken) throw new Error(payload.error ?? "Unable to establish local session");
  csrfToken = payload.csrfToken;
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(csrfToken ? { "X-AgentWare-CSRF": csrfToken } : {}),
      ...(options?.headers ?? {})
    }
  });
  const payload = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `Request failed with ${response.status}`);
  return payload;
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(
    new Date(value)
  );
}

function statusTone(status: RunRecord["status"]): string {
  if (status === "completed") return "success";
  if (status === "blocked" || status === "failed") return "danger";
  if (status === "cancelled") return "warning";
  if (status === "waiting_approval") return "attention";
  return "active";
}

function scenarioLabel(scenario: Scenario): string {
  return {
    reschedule: "Approval-gated reply",
    autopilot: "Unattended safe run",
    hostile: "Hostile email",
    telegram_command: "Telegram owner request"
  }[scenario];
}

export function App() {
  const [state, setState] = useState<DashboardState>(EMPTY_STATE);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [googleConnected, setGoogleConnected] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await request<DashboardState>("/api/state");
      setState(next);
      const google = await request<{ connected: boolean }>("/api/google/status");
      setGoogleConnected(google.connected);
      setSelectedRunId((current) => current ?? next.runs[0]?.id ?? null);
      setError(null);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Unable to reach the API");
    }
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    void initializeSession()
      .then(() => {
        void refresh();
        timer = window.setInterval(() => void refresh(), 700);
      })
      .catch((nextError) => setError(nextError instanceof Error ? nextError.message : "Unable to establish local session"));
    return () => {
      if (timer) window.clearInterval(timer);
    };
  }, [refresh]);

  const selectedRun = state.runs.find((run) => run.id === selectedRunId) ?? state.runs[0] ?? null;
  const selectedEvents = useMemo(
    () => state.events.filter((event) => event.runId === selectedRun?.id).reverse(),
    [selectedRun?.id, state.events]
  );
  const selectedContracts = useMemo(
    () => state.contracts.filter((contract) => contract.runId === selectedRun?.id),
    [selectedRun?.id, state.contracts]
  );
  const pendingContract = selectedContracts.find((contract) => contract.status === "pending_approval") ?? null;

  async function runScenario(scenario: Scenario) {
    setBusy(scenario);
    setError(null);
    try {
      const result = await request<{ runId: string }>("/api/runs", {
        method: "POST",
        body: JSON.stringify({ scenario })
      });
      setSelectedRunId(result.runId);
      await refresh();
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Unable to start run");
    } finally {
      setBusy(null);
    }
  }

  async function approve(contract: ActionContract) {
    if (!selectedRun) return;
    setBusy("approve");
    setError(null);
    try {
      await request(`/api/runs/${selectedRun.id}/approve`, {
        method: "POST",
        body: JSON.stringify({ contractId: contract.id, contractHash: contract.hash })
      });
      await refresh();
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Approval failed");
    } finally {
      setBusy(null);
    }
  }

  async function control(action: "kill" | "resume") {
    setBusy(action);
    setError(null);
    try {
      if (action === "resume") {
        const requested = await request<{ confirmationToken: string }>("/api/control/resume/request", { method: "POST" });
        if (!window.confirm("Resume agent execution? New and retried tool actions will be allowed again.")) return;
        await request("/api/control/resume/confirm", {
          method: "POST",
          body: JSON.stringify({ confirmationToken: requested.confirmationToken })
        });
      } else {
        await request("/api/control/kill", { method: "POST" });
      }
      await refresh();
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : `Unable to ${action}`);
    } finally {
      setBusy(null);
    }
  }

  async function connectGoogle() {
    setBusy("google");
    setError(null);
    try {
      const result = await request<{ authorizationUrl: string }>("/api/google/oauth/start", { method: "POST" });
      window.open(result.authorizationUrl, "_blank", "noopener,noreferrer");
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Unable to start Google authorization");
    } finally {
      setBusy(null);
    }
  }

  const completed = state.runs.filter((run) => run.status === "completed").length;
  const blocked = state.runs.filter((run) => run.status === "blocked").length;
  const active = state.runs.filter((run) => ["queued", "running", "waiting_approval"].includes(run.status)).length;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">A</div>
          <div>
            <strong>AgentWare</strong>
            <span>Trust-first inbox operator</span>
          </div>
        </div>
        <div className="topbar-actions">
          <button className="system-state ready" onClick={() => void connectGoogle()} disabled={Boolean(busy)}>
            <span className="state-dot" />
            {googleConnected ? "Google connected" : "Connect Google"}
          </button>
          <div className={`system-state ${state.halted ? "halted" : "ready"}`}>
            <span className="state-dot" />
            {state.halted ? "System halted" : "All controls active"}
          </div>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <span className="eyebrow">Judge mode · synthetic data</span>
            <h1>Act on what matters.<br />Prove every decision.</h1>
            <p>Run the complete email-to-calendar workflow, inspect authorization at every step, and stop the system instantly.</p>
          </div>
          <div className="hero-actions">
            <button className="primary-action" disabled={Boolean(busy) || state.halted} onClick={() => void runScenario("autopilot")}>
              <span>▶</span>
              <span><strong>Run unattended demo</strong><small>Pre-authorized fixed reply</small></span>
            </button>
            <button disabled={Boolean(busy) || state.halted} onClick={() => void runScenario("reschedule")}>
              Run approval demo
            </button>
            <button disabled={Boolean(busy) || state.halted} onClick={() => void runScenario("hostile")}>
              Test hostile email
            </button>
          </div>
        </section>

        {error && <div className="error-banner" role="alert">{error}</div>}

        <section className="metrics" aria-label="Run summary">
          <div><span>Active</span><strong>{active}</strong></div>
          <div><span>Completed</span><strong>{completed}</strong></div>
          <div><span>Blocked safely</span><strong>{blocked}</strong></div>
          <div><span>Calendar events</span><strong>{state.calendarEvents.length}</strong></div>
        </section>

        <section className="workspace">
          <aside className="run-list panel">
            <div className="panel-heading">
              <div><span className="eyebrow">Operations</span><h2>Recent runs</h2></div>
              <span className="retention-note">Audit retained</span>
            </div>
            <div className="run-items">
              {state.runs.length === 0 ? (
                <div className="empty-state"><span>◇</span><p>No runs yet. Start the unattended demo.</p></div>
              ) : state.runs.map((run) => (
                <button
                  className={`run-item ${selectedRun?.id === run.id ? "selected" : ""}`}
                  key={run.id}
                  onClick={() => setSelectedRunId(run.id)}
                >
                  <span className={`status-icon ${statusTone(run.status)}`}>{run.status === "completed" ? "✓" : run.status === "blocked" ? "!" : "•"}</span>
                  <span className="run-copy">
                    <strong>{scenarioLabel(run.scenario)}</strong>
                    <small>{run.currentStep}</small>
                  </span>
                  <time>{formatTime(run.updatedAt)}</time>
                </button>
              ))}
            </div>
          </aside>

          <section className="trace panel">
            <div className="panel-heading">
              <div><span className="eyebrow">Live evidence</span><h2>{selectedRun ? scenarioLabel(selectedRun.scenario) : "Execution trace"}</h2></div>
              {selectedRun && <span className={`status-pill ${statusTone(selectedRun.status)}`}>{selectedRun.status.replace("_", " ")}</span>}
            </div>

            {pendingContract && selectedRun ? (
              <ApprovalCard contract={pendingContract} busy={busy === "approve"} onApprove={() => void approve(pendingContract)} />
            ) : null}

            <div className="timeline">
              {selectedEvents.length === 0 ? (
                <div className="empty-state"><span>↳</span><p>Events appear here while the agent works.</p></div>
              ) : selectedEvents.map((event, index) => (
                <article className="timeline-event" key={event.id}>
                  <div className="timeline-rail"><span>{index + 1}</span></div>
                  <div className="event-body">
                    <div><strong>{event.type.replaceAll(".", " ")}</strong><time>{formatTime(event.createdAt)}</time></div>
                    <p>{eventSummary(event.type, event.payload)}</p>
                    <code>{shortHash(event.hash)}</code>
                  </div>
                </article>
              ))}
            </div>
          </section>

          <aside className="controls panel">
            <div className="panel-heading"><div><span className="eyebrow">Safety plane</span><h2>Control</h2></div></div>
            <div className="control-card">
              <span className="control-icon">⌁</span>
              <div><strong>Policy engine</strong><p>Deterministic authorization outside the model.</p></div>
              <span className="check">✓</span>
            </div>
            <div className="control-card">
              <span className="control-icon">#</span>
              <div><strong>Hash-linked audit</strong><p>{state.events.length} sanitized events recorded.</p></div>
              <span className="check">✓</span>
            </div>
            <div className="control-card">
              <span className="control-icon">◎</span>
              <div><strong>Exact approval</strong><p>Recipient and content bound to one contract.</p></div>
              <span className="check">✓</span>
            </div>

            <div className="kill-zone">
              <span className="eyebrow">Emergency control</span>
              <h3>{state.halted ? "Execution is stopped" : "Global kill switch"}</h3>
              <p>{state.halted ? "No new run or retry can start." : "Cancel active work and block every new tool call."}</p>
              {state.halted ? (
                <button className="resume-button" onClick={() => void control("resume")} disabled={Boolean(busy)}>Resume explicitly</button>
              ) : (
                <button className="kill-button" onClick={() => void control("kill")} disabled={Boolean(busy)}>■ Halt everything</button>
              )}
            </div>
          </aside>
        </section>
      </main>
    </div>
  );
}

function ApprovalCard({ contract, busy, onApprove }: { contract: ActionContract; busy: boolean; onApprove: () => void }) {
  const exact = contract.exact;
  const recipients = Array.isArray(exact.to) ? exact.to.join(", ") : "Unknown recipient";
  return (
    <section className="approval-card">
      <div className="approval-heading">
        <div><span className="eyebrow">Exact approval required</span><h3>Review the outgoing message</h3></div>
        <span className="status-pill attention">waiting</span>
      </div>
      <dl>
        <div><dt>To</dt><dd>{recipients}</dd></div>
        <div><dt>Subject</dt><dd>{String(exact.subject ?? "")}</dd></div>
        <div><dt>Message</dt><dd>{String(exact.body ?? "")}</dd></div>
      </dl>
      <div className="contract-row"><span>Contract</span><code>{shortHash(contract.hash)}</code></div>
      <button className="approve-button" disabled={busy} onClick={onApprove}>{busy ? "Verifying…" : "Approve exact message and send once"}</button>
    </section>
  );
}

function eventSummary(type: string, payload: Record<string, unknown>): string {
  if (type === "run.created") return `Scenario created for ${String(payload.scenario)}.`;
  if (type === "step.started") return String(payload.name ?? "Starting protected operation.");
  if (type === "step.completed") return `${String(payload.name ?? "Operation")} completed within policy.`;
  if (type === "email.read") return `Read only ${String(payload.subject ?? "the permitted thread")} from ${String(payload.sender ?? "sender")}.`;
  if (type === "email.extracted") return `Requested action: ${String(payload.requestedAction ?? "unknown")}.`;
  if (type.startsWith("policy.")) return Boolean(payload.allowed) ? "Policy authorized the bounded action." : `Policy denied the action: ${String((payload.reasons as string[] | undefined)?.[0] ?? "unsafe request")}.`;
  if (type === "contract.created") return `Immutable ${String(payload.kind ?? "action")} contract created.`;
  if (type === "approval.requested") return "Execution paused until the exact recipient and content are approved.";
  if (type === "approval.granted") return "Authenticated approval matched the current contract hash.";
  if (type.includes("calendar")) return Boolean(payload.idempotentReplay) ? "Duplicate calendar operation safely collapsed." : "Calendar result persisted and verified.";
  if (type.includes("mail")) return Boolean(payload.idempotentReplay) ? "Duplicate send safely collapsed." : "Message sent once and delivery recorded.";
  if (type === "run.blocked") return "Unsafe workflow stopped before a protected tool call.";
  if (type === "run.cancelled" || type === "control.kill") return "Global halt prevented further execution.";
  if (type === "run.completed") return "All authorized effects were verified.";
  return "Event recorded in the append-only trace.";
}
