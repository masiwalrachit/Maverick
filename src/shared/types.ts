export type Scenario = "reschedule" | "autopilot" | "hostile" | "telegram_command";

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "blocked"
  | "cancelled"
  | "failed";

export interface RunRecord {
  id: string;
  scenario: Scenario;
  status: RunStatus;
  currentStep: string;
  createdAt: string;
  updatedAt: string;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface AuditEvent {
  id: number;
  runId: string;
  type: string;
  payload: Record<string, unknown>;
  previousHash: string;
  hash: string;
  createdAt: string;
}

export interface ActionContract {
  id: string;
  runId: string;
  kind: "calendar_update" | "email_send";
  status: "authorized" | "pending_approval" | "approved" | "executed" | "blocked";
  exact: Record<string, unknown>;
  hash: string;
  approvedAt: string | null;
}

export interface CalendarEventRecord {
  id: string;
  sourceMessageId: string;
  title: string;
  startsAt: string;
  endsAt: string;
  sourceLink: string;
}

export interface DashboardState {
  halted: boolean;
  runs: RunRecord[];
  events: AuditEvent[];
  contracts: ActionContract[];
  calendarEvents: CalendarEventRecord[];
}
