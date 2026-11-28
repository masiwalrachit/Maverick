import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ActionContract,
  AuditEvent,
  CalendarEventRecord,
  DashboardState,
  RunRecord,
  RunStatus,
  Scenario
} from "../shared/types.js";
import { canonicalJson, sha256 } from "./hash.js";

const databasePath = resolve(process.env.DATABASE_PATH ?? "./data/agentware.db");
mkdirSync(dirname(databasePath), { recursive: true });

export const db = new DatabaseSync(databasePath);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");

db.exec(`
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    scenario TEXT NOT NULL,
    status TEXT NOT NULL,
    current_step TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    result_json TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    previous_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES runs(id)
  );
  CREATE TABLE IF NOT EXISTS action_contracts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    exact_json TEXT NOT NULL,
    contract_hash TEXT NOT NULL,
    approved_at TEXT,
    FOREIGN KEY(run_id) REFERENCES runs(id)
  );
  CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    source_message_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    source_link TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE,
    idempotency_key TEXT UNIQUE,
    recipient TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    sent_at TEXT,
    FOREIGN KEY(run_id) REFERENCES runs(id)
  );
  CREATE TABLE IF NOT EXISTS control_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    halted INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO control_state (id, halted, updated_at) VALUES (1, 0, datetime('now'));
  CREATE TABLE IF NOT EXISTS control_confirmations (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    token_hash TEXT NOT NULL,
    requester TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS telegram_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    next_update_offset INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO telegram_state (id, next_update_offset, updated_at) VALUES (1, 0, datetime('now'));
  CREATE TABLE IF NOT EXISTS telegram_notifications (
    contract_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(contract_id) REFERENCES action_contracts(id)
  );
`);

const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all() as Array<{ name: string }>;
if (!outboxColumns.some((column) => column.name === "idempotency_key")) {
  db.exec("ALTER TABLE outbox ADD COLUMN idempotency_key TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS outbox_idempotency_key_idx ON outbox(idempotency_key)");
}

function parseJson<T>(value: unknown): T | null {
  return typeof value === "string" && value.length > 0 ? (JSON.parse(value) as T) : null;
}

function mapRun(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    scenario: row.scenario as Scenario,
    status: row.status as RunStatus,
    currentStep: String(row.current_step),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    result: parseJson<Record<string, unknown>>(row.result_json),
    error: row.error ? String(row.error) : null
  };
}

export function createRun(id: string, scenario: Scenario): RunRecord {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO runs (id, scenario, status, current_step, created_at, updated_at) VALUES (?, ?, 'queued', 'Queued', ?, ?)"
  ).run(id, scenario, now, now);
  return getRun(id)!;
}

export function getRun(id: string): RunRecord | null {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? mapRun(row) : null;
}

export function updateRun(
  id: string,
  status: RunStatus,
  currentStep: string,
  options: { result?: Record<string, unknown>; error?: string } = {}
): void {
  db.prepare(
    "UPDATE runs SET status = ?, current_step = ?, updated_at = ?, result_json = COALESCE(?, result_json), error = COALESCE(?, error) WHERE id = ?"
  ).run(
    status,
    currentStep,
    new Date().toISOString(),
    options.result ? canonicalJson(options.result) : null,
    options.error ?? null,
    id
  );
}

export function appendAudit(runId: string, type: string, payload: Record<string, unknown>): AuditEvent {
  const previous = db
    .prepare("SELECT hash FROM audit_events WHERE run_id = ? ORDER BY id DESC LIMIT 1")
    .get(runId) as { hash?: string } | undefined;
  const previousHash = previous?.hash ?? "GENESIS";
  const createdAt = new Date().toISOString();
  const payloadJson = canonicalJson(payload);
  const hash = sha256(`${previousHash}|${runId}|${type}|${payloadJson}|${createdAt}`);
  const result = db
    .prepare(
      "INSERT INTO audit_events (run_id, type, payload_json, previous_hash, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(runId, type, payloadJson, previousHash, hash, createdAt);
  return {
    id: Number(result.lastInsertRowid),
    runId,
    type,
    payload,
    previousHash,
    hash,
    createdAt
  };
}

export function getAuditEvents(runId: string): AuditEvent[] {
  return (db.prepare("SELECT * FROM audit_events WHERE run_id = ? ORDER BY id").all(runId) as Record<string, unknown>[]).map(
    (row): AuditEvent => ({
      id: Number(row.id),
      runId: String(row.run_id),
      type: String(row.type),
      payload: parseJson<Record<string, unknown>>(row.payload_json) ?? {},
      previousHash: String(row.previous_hash),
      hash: String(row.hash),
      createdAt: String(row.created_at)
    })
  );
}

export function verifyAuditChain(runId: string): boolean {
  let previousHash = "GENESIS";
  for (const event of getAuditEvents(runId)) {
    const expected = sha256(
      `${previousHash}|${event.runId}|${event.type}|${canonicalJson(event.payload)}|${event.createdAt}`
    );
    if (event.previousHash !== previousHash || event.hash !== expected) return false;
    previousHash = event.hash;
  }
  return true;
}

export function formatRunTrace(runId: string): string {
  const run = getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  const events = getAuditEvents(runId);
  const lines = [
    `AgentWare trace ${run.id}`,
    `scenario=${run.scenario} status=${run.status} step=${run.currentStep}`,
    `audit_chain=${verifyAuditChain(runId) ? "verified" : "INVALID"} events=${events.length}`
  ];
  for (const event of events) {
    lines.push(`${event.createdAt}  ${event.type.padEnd(27)} ${canonicalJson(event.payload)}`);
  }
  return lines.join("\n");
}

export function saveContract(contract: ActionContract): void {
  db.prepare(
    "INSERT INTO action_contracts (id, run_id, kind, status, exact_json, contract_hash, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(
    contract.id,
    contract.runId,
    contract.kind,
    contract.status,
    canonicalJson(contract.exact),
    contract.hash,
    contract.approvedAt
  );
}

export function updateContractStatus(id: string, status: ActionContract["status"]): void {
  db.prepare(
    "UPDATE action_contracts SET status = ?, approved_at = CASE WHEN ? = 'approved' THEN ? ELSE approved_at END WHERE id = ?"
  ).run(status, status, new Date().toISOString(), id);
}

export function getContract(id: string): ActionContract | null {
  const row = db.prepare("SELECT * FROM action_contracts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    runId: String(row.run_id),
    kind: row.kind as ActionContract["kind"],
    status: row.status as ActionContract["status"],
    exact: parseJson<Record<string, unknown>>(row.exact_json) ?? {},
    hash: String(row.contract_hash),
    approvedAt: row.approved_at ? String(row.approved_at) : null
  };
}

export function upsertCalendarEvent(event: CalendarEventRecord): { created: boolean; event: CalendarEventRecord } {
  const existing = db
    .prepare("SELECT * FROM calendar_events WHERE source_message_id = ?")
    .get(event.sourceMessageId) as Record<string, unknown> | undefined;
  if (existing) {
    return { created: false, event: mapCalendarEvent(existing) };
  }
  db.prepare(
    "INSERT INTO calendar_events (id, source_message_id, title, starts_at, ends_at, source_link) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(event.id, event.sourceMessageId, event.title, event.startsAt, event.endsAt, event.sourceLink);
  return { created: true, event };
}

function mapCalendarEvent(row: Record<string, unknown>): CalendarEventRecord {
  return {
    id: String(row.id),
    sourceMessageId: String(row.source_message_id),
    title: String(row.title),
    startsAt: String(row.starts_at),
    endsAt: String(row.ends_at),
    sourceLink: String(row.source_link)
  };
}

export function getCalendarEventBySourceMessageId(sourceMessageId: string): CalendarEventRecord | null {
  const row = db
    .prepare("SELECT * FROM calendar_events WHERE source_message_id = ?")
    .get(sourceMessageId) as Record<string, unknown> | undefined;
  return row ? mapCalendarEvent(row) : null;
}

export function createOutboxMessage(input: {
  id: string;
  runId: string;
  idempotencyKey: string;
  recipient: string;
  subject: string;
  body: string;
}): boolean {
  const result = db.prepare(
    "INSERT OR IGNORE INTO outbox (id, run_id, idempotency_key, recipient, subject, body, status, sent_at) VALUES (?, ?, ?, ?, ?, ?, 'sent', ?)"
  ).run(input.id, input.runId, input.idempotencyKey, input.recipient, input.subject, input.body, new Date().toISOString());
  return Number(result.changes) === 1;
}

export function getOutboxMessageByIdempotencyKey(idempotencyKey: string): {
  id: string;
  runId: string;
  recipient: string;
  subject: string;
  body: string;
  status: string;
} | null {
  const row = db.prepare("SELECT * FROM outbox WHERE idempotency_key = ?").get(idempotencyKey) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    runId: String(row.run_id),
    recipient: String(row.recipient),
    subject: String(row.subject),
    body: String(row.body),
    status: String(row.status)
  };
}

export function countOutboxMessages(): number {
  return Number((db.prepare("SELECT COUNT(*) AS count FROM outbox").get() as { count: number }).count);
}

export function isHalted(): boolean {
  const row = db.prepare("SELECT halted FROM control_state WHERE id = 1").get() as { halted: number };
  return row.halted === 1;
}

export function setHalted(halted: boolean): void {
  db.prepare("UPDATE control_state SET halted = ?, updated_at = ? WHERE id = 1").run(
    halted ? 1 : 0,
    new Date().toISOString()
  );
  if (halted) {
    db.prepare("DELETE FROM control_confirmations").run();
    db.prepare(
      "UPDATE runs SET status = 'cancelled', current_step = 'Cancelled by global kill switch', updated_at = ? WHERE status IN ('queued', 'running', 'waiting_approval')"
    ).run(new Date().toISOString());
  }
}

export function requestResumeConfirmation(requester: string, ttlMs = 5 * 60_000): string {
  if (!isHalted()) throw new Error("The system is already running");
  const token = randomBytes(16).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  db.prepare(
    "INSERT OR REPLACE INTO control_confirmations (id, token_hash, requester, expires_at, created_at) VALUES (1, ?, ?, ?, ?)"
  ).run(sha256(token), requester, expiresAt, now.toISOString());
  return token;
}

export function confirmResume(requester: string, token: string): boolean {
  const row = db.prepare("SELECT * FROM control_confirmations WHERE id = 1").get() as
    | { token_hash: string; requester: string; expires_at: string }
    | undefined;
  db.prepare("DELETE FROM control_confirmations").run();
  if (!row || row.requester !== requester || row.token_hash !== sha256(token) || Date.parse(row.expires_at) < Date.now()) {
    return false;
  }
  setHalted(false);
  return true;
}

export function getTelegramUpdateOffset(): number {
  const row = db.prepare("SELECT next_update_offset FROM telegram_state WHERE id = 1").get() as {
    next_update_offset: number;
  };
  return Number(row.next_update_offset);
}

export function setTelegramUpdateOffset(offset: number): void {
  db.prepare("UPDATE telegram_state SET next_update_offset = ?, updated_at = ? WHERE id = 1").run(
    offset,
    new Date().toISOString()
  );
}

export function markTelegramContractNotified(contractId: string, chatId: string): boolean {
  const result = db
    .prepare("INSERT OR IGNORE INTO telegram_notifications (contract_id, chat_id, created_at) VALUES (?, ?, ?)")
    .run(contractId, chatId, new Date().toISOString());
  return Number(result.changes) === 1;
}

export function dashboardState(): DashboardState {
  const runs = (db.prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT 20").all() as Record<string, unknown>[]).map(mapRun);
  const events = (db.prepare("SELECT * FROM audit_events ORDER BY id DESC LIMIT 100").all() as Record<string, unknown>[]).map(
    (row): AuditEvent => ({
      id: Number(row.id),
      runId: String(row.run_id),
      type: String(row.type),
      payload: parseJson<Record<string, unknown>>(row.payload_json) ?? {},
      previousHash: String(row.previous_hash),
      hash: String(row.hash),
      createdAt: String(row.created_at)
    })
  );
  const contracts = (db.prepare("SELECT * FROM action_contracts ORDER BY rowid DESC LIMIT 20").all() as Record<string, unknown>[]).map(
    (row): ActionContract => ({
      id: String(row.id),
      runId: String(row.run_id),
      kind: row.kind as ActionContract["kind"],
      status: row.status as ActionContract["status"],
      exact: parseJson<Record<string, unknown>>(row.exact_json) ?? {},
      hash: String(row.contract_hash),
      approvedAt: row.approved_at ? String(row.approved_at) : null
    })
  );
  const calendarEvents = (db.prepare("SELECT * FROM calendar_events ORDER BY starts_at").all() as Record<string, unknown>[]).map(mapCalendarEvent);
  return { halted: isHalted(), runs, events, contracts, calendarEvents };
}

export function resetJudgeDataForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Destructive reset is available only in isolated tests");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "DELETE FROM telegram_notifications; DELETE FROM audit_events; DELETE FROM action_contracts; DELETE FROM outbox; DELETE FROM calendar_events; DELETE FROM runs; DELETE FROM control_confirmations; UPDATE telegram_state SET next_update_offset = 0, updated_at = datetime('now') WHERE id = 1;"
    );
    setHalted(false);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
