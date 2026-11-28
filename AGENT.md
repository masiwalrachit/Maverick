# Agent Architecture

The product is a trust-first inbox operator for working professionals and students. It reacts to actionable email or an authenticated chat command, extracts structured facts, proposes an action contract, applies deterministic policy, executes only authorized tools, verifies the result, and records a replayable audit trace.

The language model proposes structured facts and drafts. It cannot grant permissions, approve actions, or invoke connectors directly. The server-side policy engine is the only authorization authority.

## Initial Components

- React command center for runs, approvals, monitoring, and kill control
- Express API and persistent in-process workflow worker
- SQLite state for runs, contracts, approvals, calendar records, outbox records, control state, and audit events
- Seeded Gmail and Calendar adapters for judge mode
- Deterministic policy engine and content-bound action contracts

## Models and Cost

The model adapter will use structured output and a configurable model name. Judge mode remains runnable without personal credentials. Runtime token and cost accounting will be stored with each model event once the adapter is enabled.
