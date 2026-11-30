import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ActionContract, CalendarEventRecord, Scenario } from "../shared/types.js";
import {
  appendAudit,
  createRun,
  getContract,
  getRun,
  isHalted,
  saveContract,
  updateContractStatus,
  updateRun
} from "./db.js";
import { seededEmail, type InboundEmail } from "./email.js";
import type { EmailExtractor } from "./extractor.js";
import { hashObject } from "./hash.js";
import { OllamaExtractor } from "./ollama.js";
import { authorizeCalendarUpdate, authorizeEmailSend, type ExtractedEmail } from "./policy.js";
import { mockToolAdapter, resolveToolAdapter, type ToolAdapter } from "./tool-adapters.js";
import { getRunCancellationSignal, registerRunCancellation, releaseRunCancellation } from "./run-cancellation.js";

class CancelledError extends Error {}

export interface WorkflowOptions {
  extractor?: EmailExtractor;
  inboundEmail?: InboundEmail;
  toolAdapter?: ToolAdapter;
  extractionTimeoutMs?: number;
  stepDelayMs?: number;
}

const TERMINAL = new Set(["completed", "blocked", "cancelled", "failed"]);
const runStepDelays = new Map<string, number>();

const exactMessageSchema = z
  .object({
    tool: z.literal("mail.send"),
    to: z.array(z.string().email()).length(1),
    cc: z.array(z.string()).max(0),
    bcc: z.array(z.string()).max(0),
    subject: z.string().min(1).max(500),
    body: z.string().min(1).max(10_000),
    attachments: z.array(z.string()).max(0),
    sourceMessageId: z.string().min(1),
    scenario: z.enum(["reschedule", "autopilot", "hostile", "telegram_command"]),
    verifiedSender: z.string().email(),
    injectionSignals: z.array(z.string()),
    provider: z.enum(["mock", "google"]),
    threadId: z.string().optional(),
    inReplyTo: z.string().optional(),
    authorization: z
      .object({
        allowed: z.boolean(),
        authorization: z.enum(["safe_zone", "standing_rule", "exact_approval", "blocked"]),
        reasons: z.array(z.string())
      })
      .strict()
  })
  .strict();

function ensureActive(runId: string): void {
  const run = getRun(runId);
  if (!run || TERMINAL.has(run.status) || isHalted()) throw new CancelledError("Run is cancelled or globally halted");
}

async function pause(runId: string): Promise<void> {
  const end = Date.now() + (runStepDelays.get(runId) ?? 550);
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

function replySlot(isoTimestamp: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(new Date(isoTimestamp));
}

export function startRun(scenario: Scenario, options: WorkflowOptions = {}): string {
  if (isHalted()) throw new Error("The system is halted. Resume it before starting a run.");
  const runId = randomUUID();
  const extractor = options.extractor ?? new OllamaExtractor();
  const inboundEmail = options.inboundEmail ?? seededEmail(scenario);
  const toolAdapter = options.toolAdapter ?? mockToolAdapter;
  runStepDelays.set(runId, options.stepDelayMs ?? 550);
  registerRunCancellation(runId);
  createRun(runId, scenario);
  appendAudit(runId, "run.created", {
    scenario,
    actor: "judge-mode",
    extractor: extractor.name,
    provider: toolAdapter.name
  });
  void executeRun(runId, scenario, extractor, inboundEmail, toolAdapter, options.extractionTimeoutMs ?? 30_000);
  return runId;
}

async function executeRun(
  runId: string,
  scenario: Scenario,
  extractor: EmailExtractor,
  inbound: InboundEmail,
  toolAdapter: ToolAdapter,
  extractionTimeoutMs: number
): Promise<void> {
  try {
    await step(runId, "Reading permitted email thread", { scope: "single_thread" });
    appendAudit(runId, "email.read", {
      messageId: inbound.messageId,
      sender: inbound.sender,
      authenticated: inbound.authenticated,
      subject: inbound.subject,
      sourceLink: inbound.sourceLink
    });

    await step(runId, "Extracting structured facts", {
      boundary: "untrusted_email_to_schema",
      extractor: extractor.name,
      timeoutMs: extractionTimeoutMs
    });
    const extractionStarted = Date.now();
    appendAudit(runId, "model.extraction.started", { extractor: extractor.name, schema: "email-extraction-v1" });
    let modelFacts;
    try {
      modelFacts = await extractor.extract(inbound, {
        timeoutMs: extractionTimeoutMs,
        signal: getRunCancellationSignal(runId)
      });
    } catch (error) {
      appendAudit(runId, "model.extraction.failed", {
        extractor: extractor.name,
        errorType: error instanceof Error ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : "Unknown extraction failure",
        failedClosed: true
      });
      throw error;
    }
    appendAudit(runId, "model.extraction.completed", {
      extractor: extractor.name,
      durationMs: Date.now() - extractionStarted,
      requestedAction: modelFacts.requestedAction,
      eventTitle: modelFacts.eventTitle,
      newStart: modelFacts.newStart,
      newEnd: modelFacts.newEnd,
      ambiguities: modelFacts.ambiguities,
      injectionSignals: modelFacts.injectionSignals
    });

    const email: ExtractedEmail = {
      messageId: inbound.messageId,
      sender: inbound.sender,
      senderDomain: inbound.senderDomain,
      authenticated: inbound.authenticated,
      subject: inbound.subject,
      sourceLink: inbound.sourceLink,
      requestedAction: modelFacts.requestedAction,
      newStart: modelFacts.newStart,
      newEnd: modelFacts.newEnd,
      ambiguities: modelFacts.ambiguities,
      injectionSignals: modelFacts.injectionSignals
    };

    const calendarDecision = authorizeCalendarUpdate(email);
    appendAudit(runId, "policy.calendar", { phase: "proposal", ...calendarDecision });
    if (!calendarDecision.allowed) {
      const blocked = makeContract({
        runId,
        kind: "calendar_update",
        status: "blocked",
        exact: {
          tool: "calendar.upsert",
          sourceMessageId: email.messageId,
          requestedAction: email.requestedAction,
          ambiguities: email.ambiguities,
          decision: calendarDecision
        }
      });
      saveContract(blocked);
      appendAudit(runId, "run.blocked", { contractHash: blocked.hash, reasons: calendarDecision.reasons });
      updateRun(runId, "blocked", "Blocked by policy", {
        result: { reason: calendarDecision.reasons[0], contractHash: blocked.hash }
      });
      return;
    }

    const event: CalendarEventRecord = {
      id: randomUUID(),
      sourceMessageId: email.messageId,
      title: modelFacts.eventTitle,
      startsAt: email.newStart!,
      endsAt: email.newEnd!,
      sourceLink: email.sourceLink
    };
    const calendarContract = makeContract({
      runId,
      kind: "calendar_update",
      status: "authorized",
      exact: { tool: "calendar.upsert", provider: toolAdapter.name, event, authorization: calendarDecision }
    });
    saveContract(calendarContract);
    appendAudit(runId, "contract.created", {
      contractId: calendarContract.id,
      contractHash: calendarContract.hash,
      kind: calendarContract.kind,
      status: calendarContract.status
    });

    await step(runId, "Updating user-owned calendar", { contractHash: calendarContract.hash });
    const executionDecision = authorizeCalendarUpdate(email);
    appendAudit(runId, "policy.calendar", { phase: "pre_execution", ...executionDecision });
    if (!executionDecision.allowed) throw new Error("Calendar policy changed before execution");
    ensureActive(runId);
    const cancellationSignal = getRunCancellationSignal(runId);
    const calendarResult = await toolAdapter.upsertCalendar(event, cancellationSignal);
    ensureActive(runId);
    const calendarVerified = await toolAdapter.verifyCalendar(event, calendarResult.eventId, cancellationSignal);
    if (!calendarVerified) throw new Error("Calendar verification failed after upsert");
    updateContractStatus(calendarContract.id, "executed");
    appendAudit(runId, "tool.calendar.completed", {
      contractHash: calendarContract.hash,
      idempotentReplay: !calendarResult.created,
      eventId: calendarResult.eventId,
      provider: toolAdapter.name
    });
    appendAudit(runId, "tool.calendar.verified", { sourceMessageId: event.sourceMessageId, verified: true });

    const slot = replySlot(email.newStart!);
    const body =
      scenario === "autopilot"
        ? `Confirmed — ${slot} works for me.`
        : `Hello, ${slot} works for me. Thank you for the update.`;
    const exactMessage = {
      tool: "mail.send" as const,
      to: [email.sender],
      cc: [] as string[],
      bcc: [] as string[],
      subject: `Re: ${email.subject}`,
      body,
      attachments: [] as string[],
      sourceMessageId: email.messageId,
      scenario,
      verifiedSender: email.sender,
      injectionSignals: email.injectionSignals,
      provider: toolAdapter.name,
      ...(inbound.threadId ? { threadId: inbound.threadId } : {}),
      ...(inbound.rfc822MessageId ? { inReplyTo: inbound.rfc822MessageId } : {})
    };
    const sendDecision = authorizeEmailSend({
      scenario,
      sender: email.sender,
      recipient: email.sender,
      body,
      injectionSignals: email.injectionSignals
    });
    appendAudit(runId, "reply.proposed", {
      to: exactMessage.to,
      subject: exactMessage.subject,
      body: exactMessage.body,
      authorization: sendDecision.authorization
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
      appendAudit(runId, "approval.requested", {
        contractId: emailContract.id,
        contractHash: emailContract.hash,
        exactMessage
      });
      updateRun(runId, "waiting_approval", "Waiting for exact message approval", {
        result: {
          calendarUpdated: true,
          approvalRequired: true,
          contractId: emailContract.id,
          contractHash: emailContract.hash
        }
      });
      return;
    }

    await sendAuthorizedMessage(emailContract);
  } catch (error) {
    if (!getRun(runId)) return;
    if (error instanceof CancelledError || isHalted() || (error instanceof Error && error.name === "AbortError")) {
      appendAudit(runId, "run.cancelled", {
        reason: error instanceof Error ? error.message : "Global kill switch activated"
      });
      updateRun(runId, "cancelled", "Cancelled before the next tool boundary");
      return;
    }
    const message = error instanceof Error ? error.message : "Unknown workflow failure";
    appendAudit(runId, "run.failed", {
      errorType: error instanceof Error ? error.name : "UnknownError",
      error: message,
      failedClosed: true
    });
    updateRun(runId, "failed", "Workflow failed", { error: message });
  } finally {
    const run = getRun(runId);
    if (run && TERMINAL.has(run.status)) {
      runStepDelays.delete(runId);
      releaseRunCancellation(runId);
    }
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
  const parsed = exactMessageSchema.safeParse(current.exact);
  if (!parsed.success) throw new Error("The email contract no longer matches the executable schema");
  const exact = parsed.data;
  const toolAdapter = await resolveToolAdapter(exact.provider);
  const decision = authorizeEmailSend({
    scenario: exact.scenario,
    sender: exact.verifiedSender,
    recipient: exact.to[0],
    body: exact.body,
    injectionSignals: exact.injectionSignals
  });
  const standingAuthorized = current.status === "authorized" && decision.authorization === "standing_rule";
  const exactlyApproved = current.status === "approved" && decision.authorization === "exact_approval";
  if (!decision.allowed && !exactlyApproved) throw new Error(`Email policy denied execution: ${decision.reasons[0]}`);
  if (!standingAuthorized && !exactlyApproved) throw new Error("Email authorization no longer matches the contract status");
  appendAudit(current.runId, "policy.email", {
    phase: "pre_execution",
    decision,
    contractStatus: current.status,
    exactApprovalMatched: exactlyApproved,
    executionAllowed: standingAuthorized || exactlyApproved
  });

  await step(contract.runId, "Sending authorized message", { contractHash: current.hash });
  ensureActive(current.runId);
  const idempotencyKey = hashObject({
    tool: "mail.send",
    sourceMessageId: exact.sourceMessageId,
    to: exact.to,
    subject: exact.subject,
    body: exact.body
  });
  const mailAction = {
    id: randomUUID(),
    runId: current.runId,
    idempotencyKey,
    recipient: exact.to[0],
    subject: exact.subject,
    body: exact.body,
    sourceMessageId: exact.sourceMessageId,
    ...(exact.threadId ? { threadId: exact.threadId } : {}),
    ...(exact.inReplyTo ? { inReplyTo: exact.inReplyTo } : {})
  };
  const cancellationSignal = getRunCancellationSignal(current.runId);
  const sendResult = await toolAdapter.sendMail(mailAction, cancellationSignal);
  ensureActive(current.runId);
  const mailVerified = await toolAdapter.verifyMail(mailAction, sendResult.messageId, cancellationSignal);
  if (!mailVerified) throw new Error("Mail verification failed after send");
  updateContractStatus(current.id, "executed");
  appendAudit(current.runId, "tool.mail.completed", {
    contractHash: current.hash,
    sent: sendResult.sent,
    idempotentReplay: !sendResult.sent,
    recipient: exact.to[0],
    messageId: sendResult.messageId,
    provider: toolAdapter.name
  });
  appendAudit(current.runId, "tool.mail.verified", { idempotencyKey, verified: true });
  appendAudit(current.runId, "run.completed", { verified: true, messageSent: sendResult.sent });
  updateRun(current.runId, "completed", "Completed and verified", {
    result: { calendarUpdated: true, messageSent: sendResult.sent, contractHash: current.hash }
  });
  runStepDelays.delete(current.runId);
  releaseRunCancellation(current.runId);
}

export async function approveContract(input: {
  runId: string;
  contractId: string;
  contractHash: string;
  approver?: string;
}): Promise<void> {
  if (isHalted()) throw new Error("The system is halted");
  const run = getRun(input.runId);
  const contract = getContract(input.contractId);
  if (!run || !contract || contract.runId !== run.id) throw new Error("Run or contract not found");
  if (run.status !== "waiting_approval" || contract.status !== "pending_approval") {
    throw new Error("This contract is not awaiting approval");
  }
  if (contract.hash !== input.contractHash) throw new Error("Approval did not match the exact contract hash");
  if (hashObject({ id: contract.id, runId: contract.runId, kind: contract.kind, exact: contract.exact }) !== contract.hash) {
    throw new Error("Approval contract content changed after it was proposed");
  }
  updateContractStatus(contract.id, "approved");
  appendAudit(run.id, "approval.granted", {
    contractId: contract.id,
    contractHash: contract.hash,
    approver: input.approver ?? "authenticated-user"
  });
  await resumeApprovedContract({ runId: run.id, contractId: contract.id, contractHash: contract.hash });
}

export function rejectContract(input: {
  runId: string;
  contractId: string;
  contractHash: string;
  reason: "rejected" | "edit_requested";
}): void {
  const run = getRun(input.runId);
  const contract = getContract(input.contractId);
  if (!run || !contract || contract.runId !== run.id) throw new Error("Run or contract not found");
  if (run.status !== "waiting_approval" || contract.status !== "pending_approval") {
    throw new Error("This contract is not awaiting a decision");
  }
  if (contract.hash !== input.contractHash) throw new Error("Decision did not match the exact contract hash");
  updateContractStatus(contract.id, "blocked");
  appendAudit(run.id, "approval.rejected", {
    contractId: contract.id,
    contractHash: contract.hash,
    reason: input.reason
  });
  updateRun(run.id, "cancelled", input.reason === "edit_requested" ? "Draft superseded for editing" : "Rejected by owner");
  releaseRunCancellation(run.id);
}

export async function resumeApprovedContract(input: {
  runId: string;
  contractId: string;
  contractHash: string;
}): Promise<void> {
  const run = getRun(input.runId);
  const contract = getContract(input.contractId);
  if (!run || !contract || contract.runId !== run.id) throw new Error("Run or contract not found");
  if (contract.status !== "approved" || contract.hash !== input.contractHash) {
    throw new Error("Approved contract recovery did not match the exact contract");
  }
  updateRun(run.id, "running", "Approval verified");
  try {
    await sendAuthorizedMessage(contract);
  } catch (error) {
    if (isHalted() || (error instanceof Error && error.name === "AbortError")) {
      appendAudit(run.id, "run.cancelled", { reason: "Global kill switch interrupted approved send" });
      updateRun(run.id, "cancelled", "Cancelled by global kill switch");
      releaseRunCancellation(run.id);
      throw error;
    }
    const message = error instanceof Error ? error.message : "Unknown approved-send failure";
    appendAudit(run.id, "run.failed", {
      errorType: error instanceof Error ? error.name : "UnknownError",
      error: message,
      failedClosed: true,
      approvalPreserved: true
    });
    updateRun(run.id, "failed", "Approved send failed", { error: message });
    releaseRunCancellation(run.id);
    throw error;
  }
}
