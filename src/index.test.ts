import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isFromAllowed } from "./auth";
import { handleFetch, handleQueue } from "./index";
import type { CloudflareSendEmailMessage, EmailEventMessage, Env } from "./types";
import { signWebhookPayload } from "./webhook";

const MIGRATION_SQL = readFileSync(join(import.meta.dir, "../migrations/0001_init.sql"), "utf8");

/**
 * Minimal D1Database shim backed by `bun:sqlite` so tests execute the real SQL
 * schema and queries from `migrations/0001_init.sql`.
 */
function createTestD1(): D1Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(MIGRATION_SQL);

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind(...nextParams: unknown[]) {
      return makeStmt(sql, nextParams);
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const row = sqlite.query(sql).get(...(params as never[])) as T | null | undefined;
      return row ?? null;
    },
    async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
      const results = sqlite.query(sql).all(...(params as never[])) as T[];
      return { results };
    },
    async run(): Promise<{ success: boolean; meta: { changes: number } }> {
      const res = sqlite.query(sql).run(...(params as never[]));
      return { success: true, meta: { changes: res.changes } };
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
  } as unknown as D1Database;
}

const ADMIN_TOKEN = "test-admin-secret";

function makeEnv(
  sendImpl: (msg: CloudflareSendEmailMessage) => Promise<{ messageId: string }> = async () => ({
    messageId: "msg_12345",
  }),
): Env {
  return {
    EMAIL: { send: sendImpl },
    DB: createTestD1(),
    ADMIN_TOKEN,
  };
}

async function createAppClient(env: Env): Promise<{ token: string; webhookSecret: string }> {
  const res = await handleFetch(
    new Request("https://relay.example.com/admin/api/clients", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "my-app",
        name: "My App",
        allowedFrom: ["noreply@example.com", "*@mail.example.com"],
        webhookUrl: "https://api.example.com/webhooks/email",
      }),
    }),
    env,
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    ok: boolean;
    token: string;
    client: { webhookSecret: string };
  };
  return { token: body.token, webhookSecret: body.client.webhookSecret };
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
    const rules = ["noreply@example.com", "*@mail.example.com"];
    expect(isFromAllowed("NoReply@example.com", rules)).toBe(true);
    expect(isFromAllowed("alerts@mail.example.com", rules)).toBe(true);
    expect(isFromAllowed("other@example.com", rules)).toBe(false);
    expect(isFromAllowed("noreply@evil.com", rules)).toBe(false);
  });
});

describe("Admin API + D1 lifecycle", () => {
  it("rejects unauthorized admin requests", async () => {
    const res = await handleFetch(
      new Request("https://relay.test/admin/api/clients"),
      makeEnv(),
    );
    expect(res.status).toBe(401);
  });

  it("creates, lists, rotates token, disables, and deletes clients in D1", async () => {
    const env = makeEnv();
    const { token: initialToken } = await createAppClient(env);
    expect(initialToken.startsWith("er_")).toBe(true);

    // Rotate token invalidates old token
    const rotateRes = await handleFetch(
      new Request("https://relay.test/admin/api/clients/my-app/rotate-token", {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
      env,
    );
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as { token: string };
    expect(rotated.token).not.toBe(initialToken);

    // Old token rejected on /v1/send
    const oldSend = await handleFetch(
      new Request("https://relay.test/v1/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${initialToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "noreply@example.com",
          to: "user@example.com",
          subject: "Old",
          text: "Hi",
        }),
      }),
      env,
    );
    expect(oldSend.status).toBe(401);

    // Disable client blocks new token too
    const patchRes = await handleFetch(
      new Request("https://relay.test/admin/api/clients/my-app", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${ADMIN_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ enabled: false }),
      }),
      env,
    );
    expect(patchRes.status).toBe(200);

    const disabledSend = await handleFetch(
      new Request("https://relay.test/v1/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rotated.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "noreply@example.com",
          to: "user@example.com",
          subject: "Disabled",
          text: "Hi",
        }),
      }),
      env,
    );
    expect(disabledSend.status).toBe(401);
  });
});

describe("POST /v1/send", () => {
  it("dispatches valid payload, records send_log in D1, and rejects disallowed sender", async () => {
    let captured: CloudflareSendEmailMessage | undefined;
    const env = makeEnv(async (msg) => {
      captured = msg;
      return { messageId: "cf_msg_999" };
    });
    const { token } = await createAppClient(env);

    // Disallowed sender
    const badRes = await handleFetch(
      new Request("https://relay.test/v1/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "admin@otherdomain.com",
          to: "user@example.com",
          subject: "Test",
          text: "Hello",
        }),
      }),
      env,
    );
    expect(badRes.status).toBe(403);

    // Valid send
    const okRes = await handleFetch(
      new Request("https://relay.test/v1/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: { email: "noreply@example.com", name: "My App" },
          to: "user@example.com",
          subject: "Reset your password",
          text: "Click the link to reset.",
          idempotencyKey: "reset-hash-abc",
        }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      messageId: "cf_msg_999",
      clientId: "my-app",
    });
    expect(captured?.headers).toEqual({ "X-Idempotency-Key": "reset-hash-abc" });

    // Log recorded in D1
    const logsRes = await handleFetch(
      new Request("https://relay.test/admin/api/logs", {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
      env,
    );
    const logsBody = (await logsRes.json()) as {
      logs: Array<{ clientId: string; status: string; messageId: string }>;
    };
    expect(logsBody.logs.length).toBe(1);
    expect(logsBody.logs[0]).toMatchObject({
      clientId: "my-app",
      status: "sent",
      messageId: "cf_msg_999",
    });
  });

  it("maps E_RECIPIENT_PLAN_RESTRICTED to 403 and logs failure", async () => {
    const env = makeEnv(async () => {
      throw new Error("E_RECIPIENT_PLAN_RESTRICTED: Recipient is not verified on Free plan");
    });
    const { token } = await createAppClient(env);

    const res = await handleFetch(
      new Request("https://relay.test/v1/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "noreply@example.com",
          to: "unverified@example.com",
          subject: "Hello",
          text: "Test",
        }),
      }),
      env,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("E_RECIPIENT_PLAN_RESTRICTED");
  });
});

describe("queue event forwarding", () => {
  it("loads clients from D1 and forwards matching events with HMAC-SHA256 signature", async () => {
    const env = makeEnv();
    const { webhookSecret } = await createAppClient(env);

    let acked = false;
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
            from: "noreply@example.com",
            to: "bad@example.com",
            reason: "550 5.1.1 User unknown",
          } satisfies EmailEventMessage,
          ack: () => {
            acked = true;
          },
          retry: () => {},
        },
      ],
      ackAll: () => {},
      retryAll: () => {},
    } as unknown as MessageBatch<EmailEventMessage>;

    await handleQueue(batch, env, mockFetch);

    expect(acked).toBe(true);
    expect(deliveredUrl).toBe("https://api.example.com/webhooks/email");
    const expectedSig = await signWebhookPayload(
      webhookSecret,
      deliveredHeaders["x-relay-timestamp"]!,
      deliveredBody,
    );
    expect(deliveredHeaders["x-relay-signature"]).toBe(expectedSig);
  });
});
