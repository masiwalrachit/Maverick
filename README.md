# AgentWare Inbox Operator

A trust-first inbox and calendar agent that acts inside a bounded autonomous safe zone and requires content-bound approval before free-form external communication.

## Working Milestone

Judge mode currently supports:

- a complete unattended email-to-calendar-to-fixed-confirmation run
- a free-form reply that pauses for content-bound user approval
- a hostile email that is blocked before any protected tool effect
- persistent global halt and cancellation checks at tool boundaries
- cross-run calendar and mail idempotency
- hash-linked, append-only audit events
- a live responsive command center

Judge mode uses synthetic Gmail and Calendar adapters; no personal credentials are required.

## Development

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. The API listens on `http://localhost:8787`.

## Production Build

```bash
npm run build
npm start
```

Open `http://127.0.0.1:8787`.

## Docker

```bash
docker build -t agentware-inbox-operator .
docker run --rm -p 8787:8787 -v agentware-data:/app/data agentware-inbox-operator
```

## Verification

```bash
npm run typecheck
npm test
npm run build
```

The test suite covers unattended completion, duplicate-effect suppression, hostile-input containment, exact-contract approval, persistent cancellation, session authentication, CSRF rejection, and origin validation.

## Safety

See `SECURITY.md` for the threat model and enforced invariants. Never commit `.env`, OAuth tokens, API keys, or personal mailbox data.
