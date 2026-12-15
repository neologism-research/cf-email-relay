<p align="center">
  <img src="./assets/banner.svg" alt="cf-email-relay banner" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/neologism-research/cf-email-relay/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F6821F?style=flat&logo=cloudflareworkers&logoColor=white" alt="Cloudflare Workers + D1" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/dependencies-0-22C55E?style=flat" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/gzip-~6.5%20KiB-64748B?style=flat" alt="~6.5 KiB gzip" />
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/neologism-research/cf-email-relay">
    <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" />
  </a>
</p>

Deploy one Worker to serve transactional email for all of your apps and onboarded domains — with per-app API tokens, sender allowlists, delivery logs, signed bounce/complaint webhooks, and **only a single Worker secret (`ADMIN_TOKEN`)**.

## Why

- **One Worker for all domains** — Uses Cloudflare's account-level `send_email` binding (`env.EMAIL.send`), so any domain onboarded in your Cloudflare account can send through one deployment.
- **Minimal configuration** — Only `ADMIN_TOKEN` is stored as a Worker secret. Clients, SHA-256 hashed bearer tokens, `allowedFrom` guardrails, webhook URLs/secrets, and recent delivery logs all live in Cloudflare D1.
- **Built-in Admin Console (`/`)** — Create clients, mint & rotate bearer tokens (shown once), copy ready-to-paste `.env` snippets, send test emails, and inspect recent delivery logs.
- **Multi-app isolation** — Each client gets its own `er_...` bearer token and `allowedFrom` rules (exact addresses like `noreply@example.com` or domain wildcards like `*@example.com`), preventing one app from spoofing another app's sender domain.
- **Signed bounce & complaint webhooks** — Optional Cloudflare Queue consumer forwards Cloudflare Email Service events (`delivered`, `bounced`, `complained`) to each client's webhook URL with HMAC-SHA256 signatures.
- **Tiny footprint** — ~6.5 KiB gzipped, ~1 ms cold start, zero npm runtime dependencies.

## Architecture

```text
Your App(s) ── POST /v1/send (Bearer er_...) ──▶ email-relay Worker ──▶ env.EMAIL.send() (Cloudflare Email Service)
                                                      │   ▲
                                                D1 (clients & send_logs)
                                                      │
Admin Browser ── GET / & /admin/api/* ────────────────┘
                 (Bearer ADMIN_TOKEN)

Cloudflare Email Events Queue ──▶ queue() handler ──▶ Signed HMAC-SHA256 POST to client webhookUrl
```

## Prerequisites

- A Cloudflare account with at least one domain onboarded under **Compute → Email Service → Email Sending** (Cloudflare automatically manages SPF, DKIM, and DMARC for zones in your account).
  - **Workers Free plan:** send for free to verified destination addresses in your account (up to 200) — great for dev, staging, and internal alerts.
  - **Workers Paid plan ($5/mo):** unlocks sending to arbitrary external recipients (3,000 emails/mo included, then $0.35 / 1,000).
- [Bun](https://bun.sh) (or Node.js) and [Wrangler](https://developers.cloudflare.com/workers/wrangler/).

## Quick Start

### Option A — 1-Click Deploy

Click **Deploy to Cloudflare** above. Cloudflare automatically forks the repo, provisions a new D1 database, runs `migrations/0001_init.sql`, and deploys the Worker.

After deploy:
1. Add the `ADMIN_TOKEN` secret in **Workers & Pages → cf-email-relay → Settings → Variables and Secrets**.
2. Onboard your sending domain(s) under **Compute → Email Service → Email Sending**.
3. Open your Worker URL, sign in with `ADMIN_TOKEN`, create a client, and copy its `.env` snippet.

### Option B — CLI Deploy

1. **Clone and install:**
   ```bash
   git clone https://github.com/neologism-research/cf-email-relay.git
   cd cf-email-relay
   bun install
   ```

2. **Create your D1 database & local Wrangler config:**
   ```bash
   cp wrangler.jsonc wrangler.local.jsonc
   bunx wrangler login
   bunx wrangler d1 create email-relay-db
   ```
   Paste the returned `database_id` (and optional custom domain `routes`) into `wrangler.local.jsonc` (`wrangler.local.jsonc` is gitignored so your IDs stay private).

3. **Apply the D1 migration, set `ADMIN_TOKEN`, and deploy:**
   ```bash
   bunx wrangler d1 migrations apply email-relay-db --remote -c wrangler.local.jsonc
   bunx wrangler secret put ADMIN_TOKEN -c wrangler.local.jsonc
   bun run deploy:local
   ```

## HTTP API

### `GET /health`
Unauthenticated health check.
```json
{ "ok": true, "service": "email-relay" }
```

### `POST /v1/send`
Requires `Authorization: Bearer er_...` (a client token created in the Admin UI).

**Request body:**
```json
{
  "from": { "email": "noreply@example.com", "name": "My App" },
  "to": "user@example.com",
  "cc": [],
  "bcc": [],
  "replyTo": "support@example.com",
  "subject": "Reset your password",
  "text": "Click the link to reset your password.",
  "html": "<p>Click the link to reset your password.</p>",
  "idempotencyKey": "optional-trace-key",
  "headers": {},
  "attachments": [
    {
      "filename": "receipt.pdf",
      "content": "<base64>",
      "type": "application/pdf",
      "disposition": "attachment"
    }
  ]
}
```

- `from` and `to` accept either a string (`"user@example.com"`) or `{ "email", "name" }`. `to`, `cc`, and `bcc` also accept arrays (up to 50 total recipients).
- At least one of `text` or `html` is required.
- `from.email` must match the authenticated client's `allowedFrom` patterns, otherwise the Worker returns `403`.

**Success (`200`):**
```json
{
  "ok": true,
  "messageId": "<provider-message-id>",
  "clientId": "my-app"
}
```

**Error codes:**
- `401` — missing, invalid, or disabled client bearer token
- `403` — sender not in `allowedFrom`, or Cloudflare Free plan recipient restriction (`code: "E_RECIPIENT_PLAN_RESTRICTED"`)
- `400` — validation error
- `502` — upstream provider error (`code: "E_PROVIDER_SEND_FAILED"`)

### Webhook Verification (Optional Queue Consumer)

When a Cloudflare Email Service event-subscription Queue is attached in `wrangler.jsonc`, `email-relay` forwards events to the matching client's `webhookUrl` with:

- `X-Relay-Timestamp`: Unix timestamp in seconds
- `X-Relay-Event`: event type (e.g., `email.delivered`, `email.bounced`, `email.complained`)
- `X-Relay-Signature`: `v1=<hex(HMAC-SHA256(webhookSecret, "${timestamp}.${rawBody}"))>`

Verify the signature against the raw request body and reject timestamps older than ~5 minutes.

## Security Notes

- Client bearer tokens are generated with `crypto.getRandomValues` (192 bits of entropy) and stored in D1 only as **SHA-256 hashes** (`token_hash`). Tokens are displayed once on creation/rotation.
- `ADMIN_TOKEN` verification uses constant-time comparison over SHA-256 digests.
- For additional edge protection on custom domains, place `email-relay` behind a **Cloudflare WAF IP allowlist** or **Cloudflare Zero Trust Access Service Token** and set `"workers_dev": false`.

## Local Development

```bash
cp .dev.vars.example .dev.vars
bun run typecheck
bun test
bun run dev
```

Tests run against real SQLite (`bun:sqlite`) executing `migrations/0001_init.sql` directly.

## License

[MIT](./LICENSE)
