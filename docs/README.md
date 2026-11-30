# Maverick Documentation

Start with the path that matches what you want to verify.

| Goal | Read or run |
| --- | --- |
| Evaluate the submission in about three minutes | [Judge Guide](JUDGE_GUIDE.md) |
| Understand the execution and trust boundaries | [Architecture](ARCHITECTURE.md) |
| Configure optional real Google and Telegram test accounts | [Live Connectors](LIVE_CONNECTORS.md) |
| Review model, tools and permissions | [AGENT.md](../AGENT.md) |
| Verify the four Agentware safety controls | [SAFETY.md](../SAFETY.md) |
| Review the threat model and security invariants | [SECURITY.md](../SECURITY.md) |
| Inspect automated and Trap Pack evidence | [tests/README.md](../tests/README.md) |
| Read complete end-to-end receipts | [traces](../traces/) |

## Demo assets

The [`demo/`](demo/) directory contains command-center screenshots, a short browser demo, storyboard metadata and the recording script. These are presentation evidence; the executable judge path remains `npm run judge`.

## Documentation rule

Claims in these documents should point to a command, source boundary, test, trace or provider verification. The traces are the authoritative record of what a run actually did.
