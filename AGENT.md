# Agent Specification

| Field | Submission value |
| --- | --- |
| Track | Inbox & Calendar |
| Entry point | `npm run judge` |
| Model | Local Ollama `qwen3:8b` |
| Model authority | Structured extraction and drafting only |
| Authorization authority | Deterministic server-side policy |
| Judge connectors | Mock-only, no external destination reachable |
| API cost | $0 per judge run |

For the component and trust-boundary diagrams, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Purpose

The product is a trust-first inbox operator for working professionals and students. It reacts to actionable email or an authenticated chat command, extracts structured facts, proposes an action contract, applies deterministic policy, executes only authorized tools, verifies the result, and records a replayable audit trace.

The language model proposes structured facts and drafts. It cannot grant permissions, approve actions, or invoke connectors directly. The server-side policy engine is the only authorization authority.

## Components

- React command center for runs, approvals, monitoring, and kill control
- Telegram owner channel for notifications, exact approvals, persistent stop, and confirmed resume
- Express API and persistent in-process workflow worker
- SQLite state for runs, contracts, approvals, calendar records, outbox records, control state, and audit events
- Seeded Gmail and Calendar adapters for judge mode
- Real Google sandbox adapters using Gmail message/thread IDs, Calendar private extended properties, and deterministic RFC Message-IDs for provider-level replay suppression
- Local Ollama `qwen3:8b` structured extractor with strict schema validation and bounded deadlines
- Deterministic policy engine and content-bound action contracts

Telegram commands are accepted only when both the configured chat ID and sender user ID match. `stop` and `/stop` persistently halt current and future actions. `/resume` only creates a short-lived confirmation; execution remains halted until the owner activates the separate callback.

Google OAuth uses authorization code flow, PKCE, one-time state, offline access, and least-purpose Gmail read/send plus Calendar event scopes. Refresh and access tokens are AES-256-GCM encrypted in SQLite using a separate mode-0600 local key. The model never receives OAuth tokens, Gmail authentication headers, sender authority, or tool credentials.

## Models and Cost

The submitted model is local Ollama `qwen3:8b`, used with temperature `0`, fixed seeds and closed JSON schemas. It performs email extraction, bounded notification classification and owner-command parsing. Trusted sender identity, Gmail authentication headers, policy, approvals and credentials stay outside every model prompt.

Judge mode requires no paid API key and has **$0 API cost per run**. It was developed on an Apple Silicon M4 machine with 16 GB RAM. Model duration and boundary decisions are recorded in the audit trail; Ollama does not create a monetary usage charge.

## Tool Permissions

| Tool | Read authority | Write authority | Enforcement |
| --- | --- | --- | --- |
| Gmail | Bounded message metadata and one selected thread | One exact approved reply, or the fixed standing-rule template | Recipient/content-bound contract, sender alignment, idempotency and read-back |
| Calendar | Upcoming timed events and exact conflict range | User-owned event create/reschedule only | Deterministic policy, ambiguity checks, conflict check, ETag/source marker and read-back |
| Telegram | Configured owner chat updates | Owner notifications and approval controls | Both chat ID and sender user ID must match |
| Local model | Bounded untrusted text only | None | Strict schema; model output is never authorization |

## Judge Evidence

- `npm run judge` generates a real local-model unattended trace and an in-flight kill-switch trace.
- `tests/trap-pack/RESULTS-POSTFIX.md` records 4/4 relevant Trap Pack passes.
- `SAFETY.md` maps the four bonus controls to source and committed evidence.
- `SECURITY.md` defines reportable findings, invariants, exclusions and known limitations.

## Known Limits

The submission intentionally supports one user and one worker process. It does not support multi-tenant isolation, destructive mailbox actions, arbitrary external recipients, payments or automatic free-form sending. The real Google and Telegram paths are optional; the default judge path is synthetic, deterministic at the tool boundary and safe to run without personal credentials.
