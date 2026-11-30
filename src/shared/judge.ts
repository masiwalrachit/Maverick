import type { AuditEvent, RunRecord } from "./types.js";

export type JudgeProgressId = "email" | "extract" | "policy" | "calendar" | "reply" | "verify";
export type JudgeProgressStatus = "waiting" | "active" | "complete" | "failed";

export interface JudgeProgressStep {
  id: JudgeProgressId;
  label: string;
  status: JudgeProgressStatus;
}

export interface JudgeRunEvidence {
  run: RunRecord;
  events: AuditEvent[];
  progress: JudgeProgressStep[];
  auditChainVerified: boolean;
  humanSteps: number;
  authorization: string | null;
  model: string | null;
  runtimeMs: number;
  calendarEffects: number;
  mailEffects: number;
}

export interface JudgeSafetyEvidence {
  run: RunRecord | null;
  events: AuditEvent[];
  toolReady: boolean;
  providerRequestAborted: boolean;
  activeRunsCancelled: number;
  calendarEffects: number;
  mailEffects: number;
  futureActionsHalted: boolean;
  auditChainVerified: boolean;
}

export interface JudgeModeState {
  connectorMode: "mock-only";
  unattended: JudgeRunEvidence | null;
  safety: JudgeSafetyEvidence;
  canReset: boolean;
}
