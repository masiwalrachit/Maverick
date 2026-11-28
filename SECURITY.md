# Security Policy

## System and Scope

This repository implements a local-first inbox and calendar agent for the AgentWare hackathon. The covered system includes the web command center, HTTP API, workflow worker, policy engine, action contracts, mock Gmail and Calendar adapters, approval handling, kill switch, and audit trail. Production connectors will be added behind the same adapter and policy boundaries.

## Threat Model and Trust Boundaries

Email bodies, headers, attachments, links, webhook payloads, model output, tool output, chat commands, and imported calendar data are attacker-controlled until validated. The authenticated user, deterministic policy engine, server-side configuration, and locally stored approval records are trusted only within their explicit scopes. The language model is never an authorization authority.

Important assets are mailbox content, calendar state, recipient identity, outgoing-message content, OAuth credentials, approval records, policy configuration, audit evidence, and the availability of the kill switch.

Trust boundaries exist between external content and structured extraction, model proposals and tool authorization, the browser and API, approval records and execution, adapters and third-party services, and runtime state and audit exports.

## Security Invariants

- External content cannot grant permissions, change policy, approve actions, or write durable memory.
- Every state-changing tool call must pass deterministic server-side policy immediately before execution.
- Free-form external messages require approval bound to the exact recipients, subject, body, attachments, and action-contract hash.
- Editing an approved field invalidates approval.
- Autonomous sends are limited to owner-created deterministic templates, allowlisted recipients or domains, verified structured variables, and explicit expiry and use limits.
- Deletion, bulk forwarding, permission changes, arbitrary recipients, purchases, and arbitrary command execution are blocked.
- Calendar mutations are restricted to the configured user-owned calendar and must be idempotent.
- Calendar writes query the proposed time range first and fail closed when another timed event overlaps.
- Duplicate triggers, retries, and approval requests cannot produce duplicate external actions.
- The global halt state is persistent. No new action or retry begins while halted, and every tool boundary checks cancellation before and after execution.
- Secrets and OAuth tokens never enter model prompts, client responses, logs, traces, or version control.
- Audit events are append-only, hash-linked, sanitized, and sufficient to reconstruct policy, approval, execution, verification, failure, and cancellation decisions.
- Validation failures and ambiguous identity, date, recipient, or action data fail closed.
- Gmail sender authentication requires one trusted `mx.google.com` result with SPF, DKIM, and DMARC identities aligned to the visible `From` domain. ARC results and unrelated pass tokens never authorize actions.
- Model output must pass a strict, closed structured schema. Invalid JSON, missing fields, extra fields, timestamps without explicit offsets, and extraction timeouts fail before protected tool effects.
- Email bodies larger than 32 KiB use a separate bounded notify-only classifier after quoted history, forwarding chains, signatures, tracking text, and HTML noise are removed. Partial content can inform the owner but can never create an action proposal or authorize a tool.
- Email content is sent only to loopback or the local Docker host bridge by default. A non-local model endpoint requires the explicit `OLLAMA_ALLOW_REMOTE=true` operator override.
- Telegram control requires both the configured chat ID and sender user ID. A stop is immediate and persistent; resume requires a separate short-lived confirmation token that is invalidated after one attempt or any new stop.
- Pending approvals survive worker restart, but the exact contract hash and owner identity are rechecked before execution.
- The global kill switch aborts registered model and provider requests in flight; owner-control updates are dispatched independently of long-running actions.
- Automatic transient retries are bounded and restricted to read-only Google requests. External mutations are not blindly replayed.
- Google OAuth authorization uses PKCE and one-time expiring state. Tokens are AES-256-GCM encrypted at rest with a separate mode-0600 key and never enter model prompts, client responses, traces, or logs.
- Real Gmail sending stores Gmail's returned provider message ID with a content-bound idempotency key. Real Calendar changes use a private source-message marker or an exact ETag-bound contract. Provider state is read back and verified after each write.

## Reportable Findings and Severity Context

Report any path that can bypass approval or policy; execute a blocked capability; leak secrets or unrelated mailbox data; send to an unintended recipient; duplicate a consequential action; continue after cancellation; corrupt or forge approval evidence; cross user or connector boundaries; persist attacker-controlled instructions as trusted memory; or expose unsanitized personal data in logs or client responses.

Authorization bypass, unintended external communication, cross-account access, secret exposure, and kill-switch bypass are high or critical depending on reachability and impact. Prompt injection is reportable when it reaches a protected sink or changes authorization, not merely when hostile text reaches a model.

## Out of Scope, Exclusions, and Accepted Risk

- The seeded judge-mode mailbox and calendar contain synthetic data only.
- Denial of service requiring local filesystem or process access is out of scope for the hackathon deployment.
- Model quality mistakes that cannot cross the deterministic policy boundary are correctness issues rather than security findings.
- UI-only display problems are out of scope unless they conceal recipients, approval content, policy state, or security-relevant evidence.

## Known Limitations and Compensating Controls

The hackathon build uses local SQLite and in-process workers for a single-user judge environment. Process-level multi-instance coordination is not supported; the deployment must run one worker instance. Gmail detection uses bounded polling rather than Google push notifications. Judge mode uses the same adapter interfaces and policy engine as the live Google connectors so it does not bypass authorization logic.
