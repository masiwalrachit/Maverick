# Agent Architecture

The product is a trust-first inbox operator for working professionals and students. It reacts to actionable email or an authenticated chat command, extracts structured facts, proposes an action contract, applies deterministic policy, executes only authorized tools, verifies the result, and records a replayable audit trace.

The language model proposes structured facts and drafts. It cannot grant permissions, approve actions, or invoke connectors directly. The server-side policy engine is the only authorization authority.

## Initial Components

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

The model adapter uses Ollama structured output with a configurable model name. Trusted sender identity and authentication stay outside the model prompt. Judge mode remains runnable without personal credentials. Model duration and boundary decisions are stored in the audit trace; token accounting will be added when provider adapters are enabled.
