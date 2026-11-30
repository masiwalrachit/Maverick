# Architecture

Maverick is a local-first, single-owner inbox and calendar agent. Its architecture intentionally separates probabilistic interpretation from deterministic authority.

## System view

```mermaid
flowchart TB
    subgraph Inputs[Untrusted inputs]
      Gmail[Email and provider metadata]
      TG[Telegram owner message]
    end
    subgraph Intake[Bounded intake]
      Notify[Notify-only classifier]
      Extract[Closed-schema local extraction]
    end
    subgraph Authority[Trusted authorization plane]
      Auth[Sender and owner authentication]
      Policy[Deterministic policy engine]
      Contract[Content-bound action contract]
      Approval[Exact approval or standing rule]
      Halt[Persistent halt and cancellation registry]
    end
    subgraph Effects[Tool plane]
      Calendar[Calendar adapter]
      Mail[Gmail adapter]
      Readback[Provider read-back]
    end
    subgraph Evidence[Evidence plane]
      Audit[Append-only hash-linked events]
      Monitor[Command center and Telegram updates]
    end
    Gmail --> Notify
    Gmail --> Extract
    TG --> Extract
    Extract -->|facts and draft only| Auth
    Auth --> Policy
    Policy --> Contract
    Contract --> Approval
    Approval --> Calendar
    Approval --> Mail
    Calendar --> Readback
    Mail --> Readback
    Readback --> Audit
    Policy --> Audit
    Contract --> Audit
    Audit --> Monitor
    Halt -. abort .-> Extract
    Halt -. abort .-> Calendar
    Halt -. abort .-> Mail
```

## Execution sequence

1. **Bound the input.** Maverick reads one permitted thread or one authenticated owner command. Large email is reduced to a bounded notify-only view.
2. **Extract locally.** `qwen3:8b` returns a strict schema. Unknown fields, invalid JSON, missing offsets and timeouts fail closed.
3. **Establish authority.** Trusted provider headers, owner IDs, allowlists and application configuration—not email text—establish identity and scope.
4. **Decide in code.** The policy engine rejects unsupported actions, ambiguity, injection signals, conflicting events and unauthorized recipients.
5. **Bind the action.** A hash covers the run, tool, recipient/event and exact content. Changing an approved field changes the hash and invalidates approval.
6. **Check again.** Policy and cancellation are re-evaluated at the tool boundary.
7. **Execute idempotently.** Calendar uses a source marker or ETag-bound contract. Mail uses a content-bound idempotency key and provider message ID.
8. **Verify externally.** Maverick reads the provider state back before declaring success.
9. **Write evidence.** Every decision and result enters an append-only hash chain.

## Core components

| Component | Responsibility | Source |
| --- | --- | --- |
| Workflow orchestrator | Ordered run lifecycle and tool boundaries | `src/server/workflow.ts` |
| Policy engine | Calendar and mail authorization outside the model | `src/server/policy.ts` |
| Local extractor | Bounded Ollama request and closed-schema validation | `src/server/ollama.ts` |
| Action contracts | Exact approved/authorized effect and hash | `src/server/workflow.ts`, `src/server/db.ts` |
| Tool adapters | Mock and Google connector boundaries | `src/server/tool-adapters.ts`, `src/server/google-workspace.ts` |
| Cancellation plane | Active abort signals and persistent global halt | `src/server/run-cancellation.ts`, `src/server/control.ts` |
| Audit database | Runs, contracts, effects and hash-linked events | `src/server/db.ts` |
| Owner channel | Authentication, approvals, stop and resume | `src/server/telegram.ts` |
| Command center | Live state, decisions, approvals and evidence | `src/client/App.tsx` |

## Trust boundaries

### Model boundary

The model receives bounded untrusted content. It never receives OAuth tokens, tool credentials, trusted sender authority or permission to execute. Its output is data that must pass a closed schema and deterministic policy.

### Browser boundary

The local browser establishes a session and CSRF token. State-changing requests require same-origin validation and the CSRF header. Browser approval includes the exact contract ID and hash.

### Provider boundary

Live Google mutations are not blindly retried after ambiguous responses. Maverick uses deterministic keys, source markers, ETags and read-back to decide whether an effect already happened.

### Owner-control boundary

Telegram requires both the configured chat ID and sender user ID. Stop is immediate and persistent. Resume requires a separate, short-lived, one-use confirmation.

## Judge isolation

`npm run judge` selects mock-only Gmail and Calendar adapters. The policy engine, contracts, cancellation logic, audit store and local-model extraction are real. The connector construction prevents the run from reaching a personal account or recipient.

## Deployment scope

The submitted architecture supports one owner and one worker. Multi-tenant isolation and multi-worker coordination are intentionally outside the hackathon scope. See [SECURITY.md](../SECURITY.md) for the complete threat model and accepted risks.
