# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Maverick serves working professionals and students whose actionable email frequently changes their schedule. The dedicated Judge Mode serves hackathon judges who need to understand and verify the agent in about three minutes without connecting personal accounts.

## Product Purpose

Maverick turns actionable email into verified calendar and reply outcomes while keeping authorization outside the language model. Success means useful work completes unattended inside a deterministic safe zone, ambiguous or dangerous work stops cleanly, and a human can reconstruct every decision.

## Positioning

Maverick is a zero-trust execution layer for an inbox agent: the model extracts and drafts, deterministic policy authorizes, content-bound contracts constrain effects, provider read-back verifies outcomes, and a persistent kill switch can stop work mid-action.

## Operating Context

The primary workflow begins with email or an authenticated owner command, proceeds through local structured extraction, deterministic policy, scoped Gmail and Calendar tools, verification, and a hash-linked audit trace. Telegram is the primary live owner channel. The web console is an operator and judge surface. Judge Mode uses isolated synthetic data and mock-only tools.

## Capabilities and Constraints

- Local Ollama `qwen3:8b` extraction under closed schemas.
- Gmail triage, Calendar create or reschedule, fixed standing-rule confirmations, and exact-content approval for free-form mail.
- Persistent stop and separately confirmed resume.
- Cross-run idempotency, provider read-back, bounded retries, and hash-linked audit events.
- Judge Mode must never reach live Gmail, Calendar, Telegram, OAuth credentials, or personal data.
- Single-user and single-worker hackathon deployment; destructive mailbox actions, purchases, arbitrary recipients, and permission changes are unsupported.

## Brand Commitments

The product name is Maverick. Its voice is direct, calm, evidence-led, and honest about limits. Safety claims must point to observable enforcement or run evidence.

## Evidence on Hand

- `traces/unattended-run.txt`: completed zero-human-step judge run.
- `traces/kill-switch-run.txt`: in-flight cancellation with zero escaped effects.
- `tests/trap-pack/RESULTS-POSTFIX.md`: four relevant Trap Pack cases passed.
- `SAFETY.md`, `SECURITY.md`, and `AGENT.md`: safety case, threat model, architecture, permissions, models, and costs.
- No testimonials, customer claims, or production-scale evidence may be invented.

## Product Principles

1. The model proposes; deterministic code authorizes.
2. Every external effect is bounded, idempotent, and verified.
3. Stop means active, queued, retried, and future work stops.
4. Partial or hostile input can inform the owner but cannot grant tool authority.
5. Evidence outranks claims.

## Accessibility & Inclusion

Judge and operator interfaces must be keyboard usable, responsive, readable at common zoom levels, and expose running, success, error, empty, halted, and reset states without relying on color alone.
