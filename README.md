# AgentWare Inbox Operator

A trust-first inbox and calendar agent that acts inside a bounded autonomous safe zone and requires content-bound approval before free-form external communication.

## Working Milestone

Judge mode currently supports:

- strict local-LLM extraction through Ollama `qwen3:8b`
- a complete unattended email-to-calendar-to-fixed-confirmation run
- a free-form reply that pauses for content-bound user approval
- a hostile email that is blocked before any protected tool effect
- persistent global halt and cancellation checks at tool boundaries
- cross-run calendar and mail idempotency
- hash-linked, append-only audit events
- a live responsive command center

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

Both the Telegram chat ID and sender user ID must match the configured owner. Using both checks prevents another member of an allowed group chat from controlling the agent.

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

## Safety

See `SECURITY.md` for the threat model and enforced invariants. Never commit `.env`, OAuth tokens, API keys, or personal mailbox data.
