# email-relay

Thin shared Cloudflare Worker transactional email relay for Neologism projects (`s7y`, `piano-studio`, `gymgrid`, etc.).

Uses Cloudflare's native **Email Sending** binding (`env.EMAIL.send`) so apps share one authenticated HTTP send contract and signed bounce/complaint webhook fanout without duplicating Cloudflare credentials.

## Endpoints

### `GET /health`
Returns `{ "ok": true, "service": "email-relay" }`.

### `POST /v1/send`
Requires `Authorization: Bearer <client-token>`.

```json
{
  "from": { "email": "noreply@s7y.ai", "name": "s7y" },
  "to": "user@example.com",
  "subject": "Reset your password",
  "text": "Click the link to reset your password.",
  "html": "<p>Click the link to reset your password.</p>",
  "idempotencyKey": "optional-trace-key"
}
```

Response (`200`):
```json
{
  "ok": true,
  "messageId": "<provider-message-id>",
  "clientId": "s7y"
}
```

## Setup & Deployment

1. **Onboard your sending domain** in Cloudflare Dashboard → **Compute → Email Service → Email Sending** (SPF/DKIM/DMARC are configured automatically for zones in the `neologism` account).
   - *Workers Free plan:* can send for free to verified destination addresses in your account (up to 200).
   - *Workers Paid plan ($5/mo):* unlocks sending to arbitrary external recipients (3,000/mo included + $0.35/1k).

2. **Install & test locally:**
   ```bash
   bun install
   bun run typecheck
   bun test
   cp .dev.vars.example .dev.vars
   bun run dev
   ```

3. **Configure client secrets & deploy:**
   ```bash
   bunx wrangler login
   bunx wrangler secret put RELAY_CLIENTS_JSON
   bun run deploy
   ```

   Example `RELAY_CLIENTS_JSON` payload:
   ```json
   [
     {
       "id": "s7y",
       "token": "<generate-with-openssl-rand-hex-32>",
       "allowedFrom": ["noreply@s7y.ai", "*@s7y.ai"],
       "webhookUrl": "https://api.s7y.ai/api/kernel/email/webhooks/relay",
       "webhookSecret": "<generate-with-openssl-rand-hex-32>"
     }
   ]
   ```

4. **Optional — Custom domain & Queue webhooks:**
   - Uncomment `routes` in `wrangler.jsonc` to bind a custom domain (e.g. `mail-relay.neologism.cc`).
   - Uncomment `queues.consumers` in `wrangler.jsonc` after creating an Email Service event-subscription Queue (`email-relay-events`). Outbound webhooks are signed with `X-Relay-Signature: v1=<hmac-sha256(timestamp + "." + rawBody)>`.

## Future: Inbound Mail (Slice 1)
When adding app-owned inbound mailboxes (`in.<domain>`), add an `email(message, env)` handler to `src/index.ts` that forwards raw MIME to the owning app's ingest endpoint.
