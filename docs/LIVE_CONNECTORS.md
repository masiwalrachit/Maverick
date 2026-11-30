# Optional Live Connectors

The default judge path needs no external account. Use this guide only with dedicated test accounts after `npm run judge` works.

## Telegram owner channel

Copy `.env.example` to `.env` and set:

```text
TELEGRAM_BOT_TOKEN=...
TELEGRAM_OWNER_CHAT_ID=...
TELEGRAM_OWNER_USER_ID=...
```

Run:

```bash
npm run telegram
```

Controls:

- `/demo` starts the reviewed inbox workflow and presents the exact proposed mail contract.
- `/status` shows whether execution is ready or halted.
- `stop` or `/stop` aborts active work and blocks queued, retried and future actions.
- `/resume` creates a five-minute confirmation; it does not resume immediately.
- `/google-list` lists bounded Gmail candidates.
- `/google MESSAGE_ID` reviews one explicit message.

Natural-language commands are intentionally limited to drafting one email, adding one Calendar event, moving exactly one matched event, or reading up to ten upcoming timed events. Deletion, forwarding, attachments, CC/BCC, invitations, guessed contacts and permission changes fail closed.

## Google Gmail and Calendar test account

Configure the Google OAuth fields in `.env`. The authorized redirect URI must exactly match:

```text
http://127.0.0.1:8787/api/google/oauth/callback
```

Start the app:

```bash
npm run dev
```

Open `http://localhost:5173`, select **Connect Google**, and complete OAuth for the dedicated test account.

Useful commands:

```bash
npm run google:list
npm run google:reviewed -- GMAIL_MESSAGE_ID
```

The reviewed CLI displays the exact recipient, subject, body and contract hash. Gmail sending occurs only when the operator types the exact word `APPROVE`.

## Live inbox behavior

The Telegram worker polls the bounded Gmail query every 15 seconds by default. Every message first passes through notify-only triage.

- Important unauthenticated or non-allowlisted mail may notify the owner but cannot reach tools.
- Email bodies larger than 32 KiB are reduced to at most 8 KiB of relevant content and remain notify-only.
- Deterministic rules force notification for security alerts, deadlines, Calendar changes, payments/account issues and direct requests.
- Only a complete Calendar candidate from an authenticated, allowlisted sender with no safety issue may enter the protected workflow.

Configure trusted test senders with:

```text
MAVERICK_ALLOWLISTED_SENDERS=sender@example.com
MAVERICK_ALLOWLISTED_DOMAINS=example.com
```

Authentication must still pass. An allowlist alone does not establish sender authority.

## Connector safety properties

- OAuth uses authorization code flow with PKCE, one-time state and offline access.
- Tokens are AES-256-GCM encrypted in SQLite using a separate mode-0600 local key.
- Model prompts and traces never receive tokens or authentication headers.
- Calendar writes check exact-range conflicts before execution.
- Gmail sends persist the returned provider message ID with a content-bound idempotency key.
- Calendar changes use a private source marker or an exact ETag-bound contract.
- Mutations are read back and verified; ambiguous mutation failures are not blindly retried.

## Docker

```bash
docker build -t maverick-inbox-operator .
docker run --rm -p 127.0.0.1:8787:8787 -v maverick-data:/app/data maverick-inbox-operator
```

For Docker Desktop with host Ollama:

```text
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

Non-local model endpoints are rejected unless `OLLAMA_ALLOW_REMOTE=true` is explicitly configured, because email content crosses that boundary.
