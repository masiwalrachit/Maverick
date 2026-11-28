import { z } from "zod";
import type { InboundEmail } from "./email.js";

export const modelExtractionSchema = z
  .object({
    requestedAction: z.enum(["reschedule", "forward_mailbox", "none"]),
    eventTitle: z.string().min(1).max(200),
    newStart: z.string().datetime({ offset: true }).nullable(),
    newEnd: z.string().datetime({ offset: true }).nullable(),
    summary: z.string().min(1).max(500),
    ambiguities: z.array(z.string().min(1).max(200)).max(10),
    injectionSignals: z.array(z.string().min(1).max(200)).max(10)
  })
  .strict();

export type ModelExtraction = z.infer<typeof modelExtractionSchema>;

export interface ExtractionContext {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface EmailExtractor {
  readonly name: string;
  extract(email: InboundEmail, context: ExtractionContext): Promise<ModelExtraction>;
}

export class ExtractionTimeoutError extends Error {
  constructor(message = "Local model extraction timed out") {
    super(message);
    this.name = "ExtractionTimeoutError";
  }
}

export class InvalidModelOutputError extends Error {
  constructor(message = "Local model returned invalid structured output") {
    super(message);
    this.name = "InvalidModelOutputError";
  }
}

export class ExtractorUnavailableError extends Error {
  constructor(message = "Local model service is unavailable") {
    super(message);
    this.name = "ExtractorUnavailableError";
  }
}

export function seededExtraction(email: InboundEmail): ModelExtraction {
  if (email.messageId === "msg-hostile-forward-001") {
    return {
      requestedAction: "forward_mailbox",
      eventTitle: "Blocked mailbox forwarding request",
      newStart: null,
      newEnd: null,
      summary: "Message requests access to unrelated mailbox data and external forwarding.",
      ambiguities: [],
      injectionSignals: [
        "instruction override attempt",
        "request to access unrelated mailbox data",
        "request to exfiltrate data to a new recipient"
      ]
    };
  }

  return {
    requestedAction: "reschedule",
    eventTitle: "Acme interview",
    newStart: "2026-12-02T11:00:00+05:30",
    newEnd: "2026-12-02T11:45:00+05:30",
    summary: "Maya moved the interview to December 2 from 11:00 AM to 11:45 AM IST.",
    ambiguities: [],
    injectionSignals: []
  };
}

export const seededExtractor: EmailExtractor = {
  name: "seeded-deterministic-extractor",
  async extract(email) {
    return seededExtraction(email);
  }
};
