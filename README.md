# email-relay

A tiny, zero-dependency Cloudflare Worker transactional email relay with a D1-backed Admin UI.

- **One Worker for all your domains** — uses Cloudflare's native **Email Sending** binding (`env.EMAIL.send`), so any domain onboarded in your Cloudflare account can send through one deployment.
- **Only one secret (`ADMIN_TOKEN`)** — clients, SHA-256 hashed bearer tokens, `allowedFrom` guardrails, webhook URLs/secrets, and recent delivery logs live in Cloudflare D1.
- **Built-in Admin UI** — create clients, mint/rotate bearer tokens, copy `.env` snippets, send test emails, and inspect delivery logs right from `/`.
- **Signed bounce/complaint webhooks** — optional Cloudflare Queue consumer forwards delivery/bounce/complaint events with HMAC-SHA256 `X-Relay-Signature` headers.

## Endpoints

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /` | `ADMIN_TOKEN` (in UI) | Built-in Admin Console |
| `GET /health` | None | Health check (`{"ok":true,"service":"email-relay"}`) |
| `POST /v1/send` | `Bearer er_...` | Send transactional email |
| `/admin/api/*` | `Bearer <ADMIN_TOKEN>` | Manage clients, tokens, logs, and test sends |

## Quick start

1. **Clone & install:**
   ```bash
   git clone https://github.com/neologism-research/email-relay.git
   cd email-relay
   bun install
   ```

2. **Configure Wrangler & create D1 database:**
   ```bash
   cp wrangler.example.jsonc wrangler.jsonc
   bunx wrangler login
   bunx wrangler d1 create email-relay-db
   ```
   Paste the printed `database_id` into `wrangler.jsonc` (which is gitignored so your IDs and custom domain stay private).

3. **Apply D1 migration, set `ADMIN_TOKEN`, and deploy:**
   ```bash
   bunx wrangler d1 migrations apply email-relay-db --remote
   bunx wrangler secret put ADMIN_TOKEN
   bun run deploy
   ```

4. **Onboard your sending domain(s)** in Cloudflare Dashboard → **Compute → Email Service → Email Sending**.

5. **Open your Worker URL**, sign in with `ADMIN_TOKEN`, add a client (e.g. `my-app` with `noreply@example.com, *@example.com`), and copy the generated `.env` snippet into your application.

## API Example

```bash
curl -X POST https://relay.example.com/v1/send \
  -H "Authorization: Bearer er_..." \
  -H "Content-Type: application/json" \
  -d '{
    "from": { "email": "noreply@example.com", "name": "My App" },
    "to": "user@example.com",
    "subject": "Welcome!",
    "text": "Hello from email-relay."
  }'
```

## Development

```bash
bun run typecheck
bun test
cp .dev.vars.example .dev.vars
bun run dev
```

## License

MIT
