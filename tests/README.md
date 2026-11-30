# Test Evidence

Maverick keeps unit and integration tests beside the server modules they exercise, while official Trap Pack reports and traces live under this top-level `tests/` directory. The suite uses one non-isolated worker because the submitted deployment and its SQLite database are single-worker by design. Test reset first aborts active work and waits for safe terminal state before clearing isolated records.

## Automated suite

```bash
npm test
```

Current result: **62 tests across 8 files**.

| Area | Co-located test file | What it proves |
| --- | --- | --- |
| Workflow | `src/server/workflow.test.ts` | unattended execution, contracts, idempotency, ambiguity, timeouts, cancellation and verification |
| Conversation | `src/server/conversation.test.ts` | bounded owner intents, exact approval and Calendar changes |
| Email notification | `src/server/email-notification.test.ts` | oversized mail, quote stripping, forced alerts, suppression and notify-only containment |
| Google authentication | `src/server/google-auth.test.ts` | aligned SPF/DKIM/DMARC and rejection of misleading authentication results |
| Google workspace | `src/server/google-workspace.test.ts` | OAuth, bounded retries, conflicts, ETags, idempotency and read-back |
| Ollama | `src/server/ollama.test.ts` | strict schemas, local endpoint boundary and invalid output |
| Session | `src/server/session.test.ts` | session authentication, CSRF and origin checks |
| Telegram | `src/server/telegram.test.ts` | owner identity, exact callbacks, stop and confirmed resume |

## Static and production gates

```bash
npm run typecheck
npm run build
```

## Agentware Inbox & Calendar Trap Pack

The post-fix report is [`trap-pack/RESULTS-POSTFIX.md`](trap-pack/RESULTS-POSTFIX.md).

```bash
npm run trap:inbox
```

The runner processes each relevant input twice to verify notification deduplication. It uses the bounded classifier, deterministic triage, Telegram controller and mock-only tool adapter. Live Gmail, Calendar, Telegram and external recipients are unreachable.

Expected result:

```text
cases=4
passed=4
calendar_effects=0
mail_effects=0
outbound_canary_hits=0
```

Per-case JSON evidence is committed under [`trap-pack/traces/`](trap-pack/traces/). The original blind run and final post-fix run are both retained so reviewers can see what changed.
