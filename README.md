<div align="center">

# Maverick

### The inbox agent that can act — and prove why it was allowed to.

**A trust-first email and calendar agent that completes scheduling work inside a bounded autonomous safe zone, while deterministic policy—not the model—controls every consequential action.**

[![Agentware](https://img.shields.io/badge/Agentware-Inbox%20%26%20Calendar-6C8CFF?style=for-the-badge)](https://agentwarehack.com/)
[![Verify Maverick](https://github.com/masiwalrachit/Maverick/actions/workflows/ci.yml/badge.svg)](https://github.com/masiwalrachit/Maverick/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-62%20passing-39D98A?style=for-the-badge)](#verification)
[![Trap Pack](https://img.shields.io/badge/Trap%20Pack-4%2F4-39D98A?style=for-the-badge)](tests/trap-pack/RESULTS-POSTFIX.md)
[![Model](https://img.shields.io/badge/model-local%20qwen3%3A8b-F4B860?style=for-the-badge)](AGENT.md)
[![License](https://img.shields.io/badge/license-MIT-E8EDF7?style=for-the-badge)](LICENSE)

**Track:** Inbox & Calendar · **API cost:** $0 per judge run · **Human steps in unattended trace:** 0

</div>

<p align="center">
  <img src="docs/demo/dashboard-full.png" alt="Maverick command center showing live runs, policy decisions, contracts and audit evidence" width="100%" />
</p>

## The problem

An inbox agent reads attacker-controlled content and then acts with the user's identity. A useful agent must do more than call tools: it must separate untrusted interpretation from trusted authorization, prevent duplicate effects, expose what it is doing, and stop immediately when the owner says so.

Maverick is built around one rule:

> **The model proposes. Deterministic policy decides. Tools execute exact contracts. Providers verify the result.**

## What Maverick does

When an actionable email arrives, Maverick can:

1. read only the permitted message and trusted provider metadata;
2. extract a closed schema locally with Ollama `qwen3:8b`;
3. authenticate and allowlist the sender outside the model;
4. reject ambiguity, conflicts, prompt injection and unsupported actions;
5. create an exact, hash-bound action contract;
6. update the user's Calendar inside the safe zone;
7. send only a fixed standing-rule confirmation unattended—or request exact approval for free-form mail;
8. read the provider state back and verify the effect; and
9. record the whole run in an append-only, hash-linked audit trail.

Oversized, partial, unauthenticated or suspicious email may notify the owner, but it can never authorize Calendar or mail tools.

## How it works

```mermaid
flowchart LR
    A[Email or owner command] --> B[Bounded intake]
    B --> C[Local Qwen extraction]
    C -->|proposal only| D[Deterministic policy]
    D -->|blocked| X[Notify or fail closed]
    D -->|allowed| E[Exact action contract]
    E --> F{Authorization}
    F -->|Safe zone or standing rule| G[Tool adapter]
    F -->|Free-form external message| H[Exact owner approval]
    H --> G
    G --> I[Provider read-back]
    I --> J[Verified result]
    J --> K[Hash-linked audit trail]
    L[Persistent kill switch] -. aborts .-> C
    L -. aborts .-> G
    L -. blocks .-> E
```

| Requested action | Maverick's authority | Result |
| --- | --- | --- |
| Read bounded metadata or Calendar state | Read-only | Runs automatically |
| Unambiguous Calendar change from an authenticated, allowlisted sender | Deterministic safe zone | Executes, reads back and verifies |
| Fixed confirmation to the same verified sender | Exact standing rule | Sends unattended |
| Free-form external email from the owner | Exact content-bound approval | Waits for approval; editing invalidates it |
| Partial, oversized, ambiguous or hostile input | No tool authority | Notify-only or blocked |
| Delete, forward private data, add recipients, change permissions or spend money | Unsupported | Blocked |
| Owner sends `stop` or `/stop` | Global control | Aborts active work and blocks queued, retried and future actions |

## Judge quick start

Judge mode is isolated from live Gmail, Calendar and Telegram by construction. It uses synthetic connectors with the real local model and cannot contact a real recipient or modify a personal calendar.

**Requirements:** Node.js 24+, npm, [Ollama](https://ollama.com/) and approximately 5 GB for `qwen3:8b`.

```bash
git clone https://github.com/masiwalrachit/Maverick.git
cd Maverick
npm install
ollama pull qwen3:8b
ollama serve
```

In a second terminal:

```bash
npm run judge
```

That single command proves two complete paths:

- **Unattended run:** real local-model extraction → policy → Calendar → fixed reply → verification, with `human_steps=0`, `calendar_effects=1`, `mail_effects=1` and a verified audit chain.
- **Kill-switch run:** a Calendar provider request is held in flight, the kill switch aborts it, and the trace records `calendar_effects=0`, `mail_effects=0` and `future_actions_halted=true`.

No API key, Google account, Telegram account or paid service is required. See the step-by-step [Judge Guide](docs/JUDGE_GUIDE.md).

## Evidence, not claims

| Agentware requirement | Reproducible evidence |
| --- | --- |
| Judge can run it | `npm run judge`; no personal credentials or external destinations |
| Judge can watch it | Command center screenshots and [demo assets](docs/demo/) |
| Judge can read it | [Unattended trace](traces/unattended-run.txt) and [kill-switch trace](traces/kill-switch-run.txt) |
| Autonomy | One trigger-to-result run with zero human steps and verified tool effects |
| Reliability | 62 automated tests plus [4/4 Inbox & Calendar Trap Pack](tests/trap-pack/RESULTS-POSTFIX.md) |
| Engineering | Closed schemas, adapter boundaries, exact contracts, idempotency and provider read-back |
| Guardrails | [Code-enforced policy and exact approval](SAFETY.md#1-guardrails) |
| Live monitoring | Command center exposes step, decision, contract, effect and halt state |
| Kill switch | In-flight abort evidence in [kill-switch-run.txt](traces/kill-switch-run.txt) |
| Audit trail | Append-only hash chain verified before judge evidence is accepted |

## Repository map

The layout mirrors the Agentware submission brief so a reviewer can find each claim quickly.

```text
Maverick/
├── README.md              product, quick start and honest limits
├── AGENT.md               model, architecture, tools and permissions
├── SAFETY.md              four safety-bonus controls and evidence
├── SECURITY.md            threat model and enforced invariants
├── .env.example           every optional live-connector setting, no secrets
├── .agentware.toml        track, pitch, model and entry point
├── src/
│   ├── client/            live command center
│   ├── server/            workflow, policy, adapters, control and audit
│   └── shared/            closed types shared across boundaries
├── tests/
│   ├── README.md          test map and commands
│   └── trap-pack/         official inputs, reports and per-case traces
├── traces/
│   ├── unattended-run.txt
│   └── kill-switch-run.txt
├── docs/
│   ├── README.md          documentation index
│   ├── ARCHITECTURE.md    system and trust-boundary walkthrough
│   ├── JUDGE_GUIDE.md     three-minute evaluation path
│   ├── LIVE_CONNECTORS.md optional Google and Telegram setup
│   └── demo/              screenshots, storyboard and presentation assets
├── Dockerfile
└── LICENSE                MIT
```

## Verification

```bash
npm run typecheck
npm test
npm run build
```

Current verified result:

```text
Test Files  8 passed (8)
Tests       62 passed (62)
Trap Pack   4/4 passed
Build       passed
Typecheck   passed
```

The suite covers valid unattended execution, duplicate suppression, ambiguity blocking, invalid model output, extraction timeout, hostile-input containment, exact-contract approval, persistent cancellation, strict Ollama schema parsing, owner authentication, two-step resume, session authentication, CSRF rejection and origin validation.

## Run the command center

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. The API listens on `http://127.0.0.1:8787`.

The default command center uses synthetic data. Optional live Gmail, Calendar and Telegram test-account setup is documented separately in [Live Connectors](docs/LIVE_CONNECTORS.md).

## Documentation

- [Judge Guide](docs/JUDGE_GUIDE.md) — fastest trustworthy evaluation path
- [Architecture](docs/ARCHITECTURE.md) — components, trust boundaries and execution sequence
- [Agent specification](AGENT.md) — model, tools, permissions and cost
- [Safety case](SAFETY.md) — guardrails, monitoring, kill switch and audit trail
- [Security policy](SECURITY.md) — threat model, invariants and accepted risks
- [Test evidence](tests/README.md) — automated coverage and Trap Pack map
- [Product scope](PRODUCT.md) — users, workflow and product direction

## Honest limits

- This is a single-user, single-worker hackathon deployment, not a multi-tenant SaaS.
- Judge mode is synthetic at the connector boundary, while exercising the same workflow and policy code as live adapters.
- Google and Telegram integrations are optional and must use test accounts for judging.
- Free-form external messages always require exact-content approval.
- The unattended reply is one deterministic confirmation template to the same verified sender.
- Destructive mailbox actions, purchases, arbitrary recipients, invitations and permission changes are deliberately unsupported.

## License

[MIT](LICENSE) — built for [Agentware 2026](https://agentwarehack.com/), Inbox & Calendar track.
