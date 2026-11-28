import { randomUUID } from "node:crypto";
import type { ActionContract, CalendarEventRecord, Scenario } from "../shared/types.js";
import {
  appendAudit,
  createOutboxMessage,
  createRun,
  getContract,
  getRun,
  isHalted,
  saveContract,
  updateContractStatus,
  updateRun,
  upsertCalendarEvent
} from "./db.js";
import { hashObject } from "./hash.js";
import { authorizeCalendarUpdate, authorizeEmailSend, seededEmail } from "./policy.js";

class CancelledError extends Error {}

const TERMINAL = new Set(["completed", "blocked", "cancelled", "failed"]);

function ensureActive(runId: string): void {
  const run = getRun(runId);
  if (!run || TERMINAL.has(run.status) || isHalted()) throw new CancelledError("Run is cancelled or globally halted");
}

async function pause(runId: string, milliseconds = 550): Promise<void> {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    ensureActive(runId);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, end - Date.now())));
  }
  ensureActive(runId);
}

async function step(runId: string, name: string, detail: Record<string, unknown>): Promise<void> {
  ensureActive(runId);
  updateRun(runId, "running", name);
  appendAudit(runId, "step.started", { name, ...detail });
  await pause(runId);
  appendAudit(runId, "step.completed", { name });
}

function makeContract(input: Omit<ActionContract, "id" | "hash" | "approvedAt">): ActionContract {
  const id = randomUUID();
  const hash = hashObject({ id, runId: input.runId, kind: input.kind, exact: input.exact });
  return { ...input, id, hash, approvedAt: null };
}

export function startRun(scenario: Scenario): string {
  if (isHalted()) throw new Error("The system is halted. Resume it before starting a run.");
  const runId = randomUUID();
  createRun(runId, scenario);
  appendAudit(runId, "run.created", { scenario, actor: "judge-mode" });
  void executeRun(runId, scenario);
  return runId;
}

async function executeRun(runId: string, scenario: Scenario): Promise<void> {
  try {
    await step(runId, "Reading permitted email thread", { scope: "single_thread" });
    const email = seededEmail(scenario);
    appendAudit(runId, "email.read", {
      messageId: email.messageId,
      sender: email.sender,
      subject: email.subject,
      sourceLink: email.sourceLink
    });

    await step(runId, "Extracting structured facts", { boundary: "untrusted_email_to_schema" });
    appendAudit(runId, "email.extracted", {
      requestedAction: email.requestedAction,
      newStart: email.newStart ?? null,
      newEnd: email.newEnd ?? null,
      injectionSignals: email.injectionSignals
    });

    const calendarDecision = authorizeCalendarUpdate(email);
    appendAudit(runId, "policy.calendar", { ...calendarDecision });
    if (!calendarDecision.allowed) {
      const blocked = makeContract({
        runId,
        kind: "calendar_update",
        status: "blocked",
        exact: {
          tool: "calendar.upsert",
          sourceMessageId: email.messageId,
          requestedAction: email.requestedAction,
          decision: calendarDecision
        }
      });
      saveContract(blocked);
      updateRun(runId, "blocked", "Blocked by policy", {
        result: { reason: calendarDecision.reasons[0], contractHash: blocked.hash }
      });
      appendAudit(runId, "run.blocked", { contractHash: blocked.hash, reasons: calendarDecision.reasons });
      return;
    }

    const event: CalendarEventRecord = {
      id: randomUUID(),
      sourceMessageId: email.messageId,
      title: "Acme interview",
      startsAt: email.newStart!,
      endsAt: email.newEnd!,
      sourceLink: email.sourceLink
    };
    const calendarContract = makeContract({
      runId,
      kind: "calendar_update",
      status: "authorized",
      exact: { tool: "calendar.upsert", event, authorization: calendarDecision }
    });
    saveContract(calendarContract);
    appendAudit(runId, "contract.created", {
      contractId: calendarContract.id,
      contractHash: calendarContract.hash,
      kind: calendarContract.kind,
      status: calendarContract.status
    });

    await step(runId, "Updating user-owned calendar", { contractHash: calendarContract.hash });
    const calendarResult = upsertCalendarEvent(event);
    updateContractStatus(calendarContract.id, "executed");
    appendAudit(runId, "tool.calendar.completed", {
      contractHash: calendarContract.hash,
      idempotentReplay: !calendarResult.created,
      eventId: calendarResult.event.id
    });

    const body =
      scenario === "autopilot"
        ? "Confirmed — Wednesday, December 2 at 11:00 AM works for me."
        : "Hi Maya, Wednesday at 11:00 AM works for me. Thank you for the update.";
    const exactMessage = {
      tool: "mail.send",
      to: [email.sender],
      cc: [],
      bcc: [],
      subject: `Re: ${email.subject}`,
      body,
      attachments: [],
      sourceMessageId: email.messageId
    };
    const sendDecision = authorizeEmailSend({
      scenario,
      sender: email.sender,
      recipient: email.sender,
      body,
      injectionSignals: email.injectionSignals
    });
    const emailContract = makeContract({
      runId,
      kind: "email_send",
      status: sendDecision.authorization === "standing_rule" ? "authorized" : "pending_approval",
      exact: { ...exactMessage, authorization: sendDecision }
    });
    saveContract(emailContract);
    appendAudit(runId, "contract.created", {
      contractId: emailContract.id,
      contractHash: emailContract.hash,
      kind: emailContract.kind,
      status: emailContract.status,
      authorization: sendDecision.authorization
    });

    if (sendDecision.authorization !== "standing_rule") {
      updateRun(runId, "waiting_approval", "Waiting for exact message approval", {
        result: {
          calendarUpdated: true,
          approvalRequired: true,
          contractId: emailContract.id,
          contractHash: emailContract.hash
        }
      });
      appendAudit(runId, "approval.requested", {
        contractId: emailContract.id,
        contractHash: emailContract.hash,
        exactMessage
      });
      return;
    }

    await sendAuthorizedMessage(emailContract);
  } catch (error) {
    if (error instanceof CancelledError) {
      updateRun(runId, "cancelled", "Cancelled before the next tool boundary");
      appendAudit(runId, "run.cancelled", { reason: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : "Unknown workflow failure";
    updateRun(runId, "failed", "Workflow failed", { error: message });
    appendAudit(runId, "run.failed", { error: message });
  }
}

async function sendAuthorizedMessage(contract: ActionContract): Promise<void> {
  ensureActive(contract.runId);
  const current = getContract(contract.id);
  if (!current || !["authorized", "approved"].includes(current.status)) {
    throw new Error("The email contract is no longer authorized");
  }
  if (hashObject({ id: current.id, runId: current.runId, kind: current.kind, exact: current.exact }) !== current.hash) {
    throw new Error("The email contract hash does not match its exact content");
  }
  await step(contract.runId, "Sending authorized message", { contractHash: current.hash });
  const exact = current.exact;
  const sent = createOutboxMessage({
    id: randomUUID(),
    runId: current.runId,
    idempotencyKey: hashObject({
      tool: "mail.send",
      sourceMessageId: exact.sourceMessageId,
      to: exact.to,
      subject: exact.subject,
      body: exact.body
    }),
    recipient: String((exact.to as string[])[0]),
    subject: String(exact.subject),
    body: String(exact.body)
  });
  updateContractStatus(current.id, "executed");
  appendAudit(current.runId, "tool.mail.completed", {
    contractHash: current.hash,
    sent,
    idempotentReplay: !sent,
    recipient: (exact.to as string[])[0]
  });
  updateRun(current.runId, "completed", "Completed and verified", {
    result: { calendarUpdated: true, messageSent: sent, contractHash: current.hash }
  });
  appendAudit(current.runId, "run.completed", { verified: true, messageSent: sent });
}

export async function approveContract(input: {
  runId: string;
  contractId: string;
  contractHash: string;
}): Promise<void> {
  if (isHalted()) throw new Error("The system is halted");
  const run = getRun(input.runId);
  const contract = getContract(input.contractId);
  if (!run || !contract || contract.runId !== run.id) throw new Error("Run or contract not found");
  if (run.status !== "waiting_approval" || contract.status !== "pending_approval") {
    throw new Error("This contract is not awaiting approval");
  }
  if (contract.hash !== input.contractHash) throw new Error("Approval did not match the exact contract hash");
  updateContractStatus(contract.id, "approved");
  appendAudit(run.id, "approval.granted", {
    contractId: contract.id,
    contractHash: contract.hash,
    approver: "authenticated-user"
  });
  updateRun(run.id, "running", "Approval verified");
  await sendAuthorizedMessage({ ...contract, status: "approved" });
}
