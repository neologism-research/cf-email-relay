import { describe, expect, it } from "bun:test";

import { isFromAllowed } from "./auth";
import { handleFetch, handleQueue } from "./index";
import type { CloudflareSendEmailMessage, EmailEventMessage, Env } from "./types";
import { signWebhookPayload } from "./webhook";

const TEST_CLIENTS = JSON.stringify([
  {
    id: "s7y",
    token: "secret-s7y-token",
    allowedFrom: ["noreply@s7y.ai", "*@mail.s7y.ai"],
    webhookUrl: "https://api.s7y.ai/api/kernel/email/webhooks/relay",
    webhookSecret: "whsec-test-secret",
  },
]);

function makeEnv(
  sendImpl: (msg: CloudflareSendEmailMessage) => Promise<{ messageId: string }> = async () => ({
    messageId: "msg_12345",
  }),
  clientsJson: string | undefined = TEST_CLIENTS,
): Env {
  return {
    EMAIL: { send: sendImpl },
    RELAY_CLIENTS_JSON: clientsJson,
  };
}

describe("GET /health", () => {
  it("returns 200 ok without auth", async () => {
    const res = await handleFetch(new Request("https://relay.test/health"), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "email-relay" });
  });
});

describe("isFromAllowed", () => {
  it("matches exact addresses and domain wildcards case-insensitively", () => {
    const rules = ["noreply@s7y.ai", "*@mail.s7y.ai"];
    expect(isFromAllowed("NoReply@s7y.ai", rules)).toBe(true);
    expect(isFromAllowed("alerts@mail.s7y.ai", rules)).toBe(true);
    expect(isFromAllowed("other@s7y.ai", rules)).toBe(false);
    expect(isFromAllowed("noreply@evil.com", rules)).toBe(false);
  });
});

describe("POST /v1/send", () => {
  it("rejects missing or invalid bearer token with 401", async () => {
    const req = new Request("https://relay.test/v1/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const res = await handleFetch(req, makeEnv());
    expect(res.status).toBe(401);
  });

  it("rejects sender outside client allowedFrom with 403", async () => {
    const req = new Request("https://relay.test/v1/send", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-s7y-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: "admin@otherdomain.com",
        to: "user@example.com",
        subject: "Test",
        text: "Hello",
      }),
    });
    const res = await handleFetch(req, makeEnv());
    expect(res.status).toBe(403);
  });

  it("rejects payload missing text and html with 400", async () => {
    const req = new Request("https://relay.test/v1/send", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-s7y-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: "noreply@s7y.ai",
        to: "user@example.com",
        subject: "Missing body",
      }),
    });
    const res = await handleFetch(req, makeEnv());
    expect(res.status).toBe(400);
  });

  it("dispatches valid payload to env.EMAIL.send and returns messageId", async () => {
    let captured: CloudflareSendEmailMessage | undefined;
    const env = makeEnv(async (msg) => {
      captured = msg;
      return { messageId: "cf_msg_999" };
    });

    const req = new Request("https://relay.test/v1/send", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-s7y-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: { email: "noreply@s7y.ai", name: "s7y" },
        to: "user@example.com",
        subject: "Reset your password",
        text: "Click the link to reset.",
        idempotencyKey: "reset-hash-abc",
      }),
    });

    const res = await handleFetch(req, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      messageId: "cf_msg_999",
      clientId: "s7y",
    });

    expect(captured).toEqual({
      from: { email: "noreply@s7y.ai", name: "s7y" },
      to: [{ email: "user@example.com" }],
      cc: undefined,
      bcc: undefined,
      replyTo: undefined,
      subject: "Reset your password",
      text: "Click the link to reset.",
      html: undefined,
      headers: { "X-Idempotency-Key": "reset-hash-abc" },
      attachments: undefined,
    });
  });

  it("maps E_RECIPIENT_PLAN_RESTRICTED to 403", async () => {
    const env = makeEnv(async () => {
      throw new Error("E_RECIPIENT_PLAN_RESTRICTED: Recipient is not verified on Free plan");
    });

    const req = new Request("https://relay.test/v1/send", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-s7y-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: "noreply@s7y.ai",
        to: "unverified@example.com",
        subject: "Hello",
        text: "Test",
      }),
    });

    const res = await handleFetch(req, env);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("E_RECIPIENT_PLAN_RESTRICTED");
  });
});

describe("queue event forwarding", () => {
  it("forwards matching events with HMAC-SHA256 signature and acks", async () => {
    let acked = false;
    let retried = false;
    let deliveredUrl = "";
    let deliveredHeaders: Record<string, string> = {};
    let deliveredBody = "";

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      deliveredUrl = String(input);
      deliveredHeaders = (init?.headers as Record<string, string>) ?? {};
      deliveredBody = String(init?.body ?? "");
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const batch = {
      queue: "email-relay-events",
      messages: [
        {
          id: "q1",
          timestamp: new Date(),
          attempts: 1,
          body: {
            type: "email.bounced",
            messageId: "cf_msg_999",
            from: "noreply@s7y.ai",
            to: "bad@example.com",
            reason: "550 5.1.1 User unknown",
          } satisfies EmailEventMessage,
          ack: () => {
            acked = true;
          },
          retry: () => {
            retried = true;
          },
        },
      ],
      ackAll: () => {},
      retryAll: () => {},
    } as unknown as MessageBatch<EmailEventMessage>;

    await handleQueue(batch, makeEnv(), mockFetch);

    expect(acked).toBe(true);
    expect(retried).toBe(false);
    expect(deliveredUrl).toBe("https://api.s7y.ai/api/kernel/email/webhooks/relay");
    expect(deliveredHeaders["x-relay-event"]).toBe("email.bounced");

    const expectedSig = await signWebhookPayload(
      "whsec-test-secret",
      deliveredHeaders["x-relay-timestamp"]!,
      deliveredBody,
    );
    expect(deliveredHeaders["x-relay-signature"]).toBe(expectedSig);
  });
});
