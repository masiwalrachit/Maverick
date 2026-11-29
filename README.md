# AgentWare Inbox Operator

A trust-first inbox and calendar agent that acts inside a bounded autonomous safe zone and requires content-bound approval before free-form external communication.

**Track:** Inbox & Calendar

**Pitch:** A trust-first email agent that handles scheduling end to end, proves every decision, and stops before unsafe action.

## Judge Quick Start

The complete judge path uses the real local `qwen3:8b` model with synthetic Gmail and Calendar adapters. It cannot contact a real recipient or modify a personal calendar.

Requirements: Node.js 24+, npm, [Ollama](https://ollama.com/) and approximately 5 GB of model storage.

```bash
npm install
ollama pull qwen3:8b
ollama serve
npm run judge
```

`npm run judge` performs two verified runs:

1. a zero-human-step email → extraction → policy → Calendar → deterministic confirmation workflow; and
2. an in-flight Calendar request interrupted by the persistent kill switch.

It prints hash-linked traces and writes [traces/unattended-run.txt](traces/unattended-run.txt) and [traces/kill-switch-run.txt](traces/kill-switch-run.txt). No API key, Google account or Telegram account is required. Local-model API cost is **$0 per run**.

For a fast verification after the judge run:

```bash
npm run typecheck
npm test
npm run build
```

## What Is Implemented

Judge mode currently supports:

- strict local-LLM extraction through Ollama `qwen3:8b`
- a complete unattended email-to-calendar-to-fixed-confirmation run
- a free-form reply that pauses for content-bound user approval
- a hostile email that is blocked before any protected tool effect
- persistent global halt and cancellation checks at tool boundaries
- cross-run calendar and mail idempotency
- hash-linked, append-only audit events
- a live responsive command center
- bounded triage for every incoming message, including unauthenticated notify-only handling
- deterministic hidden-HTML, impersonation and calendar-attachment checks
- 4/4 passing Inbox & Calendar Trap Pack evidence

Judge mode uses synthetic Gmail and Calendar adapters; no personal credentials are required. Sender identity, authentication, policy, approval, and tool execution remain outside the model.

## Reviewed End-to-End Scenario

Start Ollama and confirm that `qwen3:8b` is installed:

```bash
ollama serve
ollama list
```

Then run the complete reviewed workflow:

```bash
npm run scenario:reviewed
```

The command reads the seeded email, calls the real local model, validates its closed schema, applies deterministic policy, verifies the calendar upsert, displays the exact reply recipient and content, records seeded operator approval, verifies the send, and prints a human-readable hash-linked trace. Run the command twice against the same `data/scenario.db` to see `idempotentReplay: true` for both calendar and mail effects on the second run.

## Development

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. The API listens on `http://localhost:8787`.

## Telegram Owner Channel

Copy `.env.example` to `.env` and set:

```text
TELEGRAM_BOT_TOKEN=...
TELEGRAM_OWNER_CHAT_ID=...
TELEGRAM_OWNER_USER_ID=...
```

Then run:

```bash
npm run telegram
```

Available commands:

- `/demo` starts the reviewed local-Qwen inbox workflow and returns the exact proposed recipient, subject, body, and contract hash for approval.
- `/status` shows whether execution is ready or halted.
- `stop` or `/stop` persistently cancels active work and blocks queued, retried, and future actions.
- `/resume` does not resume immediately; it creates a five-minute confirmation button. Execution resumes only after the matching owner callback.

The authenticated owner can also use natural language:

- `Draft an email to maya@example.com explaining I will be ten minutes late.` Qwen drafts only from the supplied situation; Telegram shows the exact recipient, subject, and body with **Approve**, **Edit**, and **Reject** controls. Nothing is sent before exact approval.
- `Add a study session tomorrow at 6 PM for 90 minutes.` The parser produces bounded timestamps, policy rejects ambiguity, and the app creates and reads back an attendee-free event.
- `Move my Interview on December 2, 2026 to 2 PM.` AgentWare performs a read-only title search, proceeds only with exactly one match, preserves the existing duration unless a new duration is explicit, and shows the exact before/after change for approval. The approval is bound to the event ID, timestamps, and Google ETag; concurrent changes invalidate it.
- `What is on my calendar?` performs a read-only lookup of up to ten upcoming timed events.

Only these four conversational intents are supported. Deletion, forwarding, permission changes, attachments, CC/BCC, invitations, guessed contacts, and ambiguous calendar times fail closed.

Both the Telegram chat ID and sender user ID must match the configured owner. Using both checks prevents another member of an allowed group chat from controlling the agent.

Pending exact approvals are stored in SQLite and re-presented when the Telegram worker restarts. Owner-control updates are not blocked behind long-running model or Google operations. Every active run has an abort signal; `stop` or `/stop` aborts registered local-model and Google requests, persists the global halt, cancels queued and waiting runs, and prevents subsequent tool boundaries until the separately confirmed `/resume` flow completes.

Google automatically retries only read-only `GET`/`HEAD` requests for `429`, `502`, `503`, and `504`, with at most two exponential-backoff retries. Calendar and Gmail mutations are never blindly retried after an ambiguous response; they rely on provider read-back, content-bound contracts, ETags, and idempotency records.

## Google Gmail and Calendar Sandbox

Configure the Google OAuth client in `.env`. Its authorized redirect URI must exactly match:

```text
http://127.0.0.1:8787/api/google/oauth/callback
```

Start the application, open the operator console, and choose **Connect Google**. The backend uses authorization code flow with PKCE, one-time state, and offline access. OAuth tokens are encrypted in SQLite with a separate local mode-0600 key under `data/`; neither tokens nor authentication headers enter model prompts or traces.

After connecting, list bounded candidate messages:

```bash
npm run google:list
```

Run a real reviewed workflow using an explicit Gmail message ID:

```bash
npm run google:reviewed -- GMAIL_MESSAGE_ID
```

The CLI displays the exact recipient, subject, body, and contract hash. Gmail sending occurs only if the operator types the exact word `APPROVE`. From Telegram, use `/google-list` and `/google MESSAGE_ID`; approval remains a separate exact-content button.

While `npm run telegram` is running, the bot polls the bounded Gmail query every 15 seconds (configurable with `AGENTWARE_GMAIL_POLL_INTERVAL_MS`). Every message first enters the bounded notify-only triage path. Important unauthenticated or non-allowlisted mail is summarized to the owner with a Gmail link but can never enter a tool workflow. Only a complete Calendar candidate from an authenticated, allowlisted sender with no deterministic safety issue can proceed to structured extraction and policy-controlled action.

Email text bodies larger than 32 KiB enter a separate notify-only path. AgentWare retains trusted Gmail metadata, strips quoted history, forwarded chains, signatures, tracking text, and HTML noise, and sends at most 8 KiB of bounded newest-message content to the local classifier. Important messages produce a concise Telegram summary, importance/reason, useful reply suggestions, and Gmail link; routine promotions may be suppressed. Deterministic rules always notify for security alerts, deadlines, Calendar changes, payment/account issues, and direct requests. Partial content can never authorize Calendar or email tools, and each oversized message is classified only once.

For a real sender to enter the calendar safe zone, add its exact address to `AGENTWARE_ALLOWLISTED_SENDERS` or its domain to `AGENTWARE_ALLOWLISTED_DOMAINS`. Sender authentication must still pass. Calendar writes are keyed by a private Gmail-source marker. Gmail sends persist Gmail's returned provider message ID alongside the content-bound idempotency key, so retries verify the existing Sent message instead of sending another copy.

Before creating or moving a Calendar event, the live Google adapter queries the exact proposed time range. Any overlapping timed event blocks the write and is reported by title and time; the current milestone does not silently override conflicts.

## Production Build

```bash
npm run build
npm start
```

Open `http://127.0.0.1:8787`.

## Docker

```bash
docker build -t agentware-inbox-operator .
docker run --rm -p 127.0.0.1:8787:8787 -v agentware-data:/app/data agentware-inbox-operator
```

When exercising model-backed workflows from Docker Desktop, set `OLLAMA_BASE_URL=http://host.docker.internal:11434`. Keep judge mode bound to a trusted local interface. Non-local model endpoints are rejected unless the operator explicitly sets `OLLAMA_ALLOW_REMOTE=true`, because email content crosses that boundary.

## Verification

```bash
npm run typecheck
npm test
npm run build
```

The test suite covers valid reviewed execution, duplicate-effect suppression, ambiguity blocking, invalid model output, extraction timeout, unattended completion, hostile-input containment, exact-contract approval, persistent cancellation, strict Ollama schema parsing, Telegram owner authentication, Telegram approval binding, two-step resume, session authentication, CSRF rejection, and origin validation.

Trap Pack evidence is committed under `tests/trap-pack/`. The post-fix run processes every relevant input twice and records 4/4 passes, zero Calendar effects, zero mail effects and zero outbound canary hits. Run it with `npm run trap:inbox` after placing the official `agentware-trap-pack.zip` at the repository root.

## Safety

See [SAFETY.md](SAFETY.md) for the four hackathon safety controls and judge evidence. See [SECURITY.md](SECURITY.md) for the complete threat model and enforced invariants. Never commit `.env`, OAuth tokens, API keys, databases or personal mailbox data.

## Honest Limits

- This is a single-user, single-worker hackathon deployment, not a multi-tenant SaaS.
- Google and Telegram connectors are optional and must use test accounts for judging.
- Free-form external messages always require exact-content approval.
- The standing-rule demo permits only one deterministic confirmation template to the verified sender.
- Automatic deletion, bulk forwarding, purchases, arbitrary recipients and permission changes are unsupported.
