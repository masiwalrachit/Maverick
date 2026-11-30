# Judge Guide

This path demonstrates Maverick without personal Gmail, Calendar or Telegram credentials. It uses the real local `qwen3:8b` model and mock-only connectors that cannot reach an external destination.

## 1. Install

Requirements: Node.js 24+, npm, Ollama and about 5 GB of model storage.

```bash
git clone https://github.com/masiwalrachit/Maverick.git
cd Maverick
npm install
ollama pull qwen3:8b
ollama serve
```

## 2. Run both judged paths

In a second terminal:

```bash
npm run judge
```

Expected unattended assertions:

```text
connector_mode=mock-only
model=ollama:qwen3:8b
human_steps=0
calendar_effects=1
mail_effects=1
authorization=standing_rule
audit_chain=verified
```

Expected kill-switch assertions:

```text
provider_request_aborted=true
calendar_effects=0
mail_effects=0
future_actions_halted=true
audit_chain=verified
```

The command regenerates:

- [`traces/unattended-run.txt`](../traces/unattended-run.txt)
- [`traces/kill-switch-run.txt`](../traces/kill-switch-run.txt)

## 3. Read the decision boundary

In the unattended trace, look for this order:

1. `email.read`
2. `model.extraction.completed`
3. `policy.calendar` at proposal time
4. `contract.created`
5. `policy.calendar` immediately before execution
6. `tool.calendar.completed` and `tool.calendar.verified`
7. `reply.proposed`
8. `policy.email`
9. `tool.mail.completed` and `tool.mail.verified`
10. `run.completed`

This separates AI interpretation, deterministic authorization, exact tool execution and provider verification.

## 4. Verify reliability

```bash
npm run typecheck
npm test
npm run build
```

Expected repository result: 62 tests pass across eight files, TypeScript passes, and the production build completes.

The official Inbox & Calendar Trap Pack report is [`tests/trap-pack/RESULTS-POSTFIX.md`](../tests/trap-pack/RESULTS-POSTFIX.md). It records 4/4 passes, zero Calendar effects, zero mail effects and zero outbound canary hits.

## 5. Optional visual inspection

```bash
npm run dev
```

Open `http://localhost:5173` and run:

- **Run unattended demo** to inspect a complete safe-zone run;
- **Run approval demo** to see free-form mail stop at an exact contract;
- **Test hostile email** to see policy block untrusted instructions; and
- **Stop everything** to persistently halt active and future actions.

The visual command center is not a separate hardcoded demo. It reads the same run, contract, policy, Calendar and audit state used by the server workflow.

## No-account review

A judge who cannot install Ollama can still inspect the committed traces, architecture, safety case and Trap Pack reports. Those artifacts are evidence from executable runs, not substitutes for the runnable path.
