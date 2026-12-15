import { authenticateRequest, isFromAllowed, parseClients } from "./auth";
import type { EmailEventMessage, Env } from "./types";
import { validateSendPayload } from "./validation";
import { findClientForEvent, forwardEmailEvent } from "./webhook";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function classifyProviderError(err: unknown): { status: number; code: string; message: string } {
  const message = err instanceof Error ? err.message : String(err);

  if (message.includes("E_RECIPIENT_PLAN_RESTRICTED")) {
    return {
      status: 403,
      code: "E_RECIPIENT_PLAN_RESTRICTED",
      message,
    };
  }

  return {
    status: 502,
    code: "E_PROVIDER_SEND_FAILED",
    message,
  };
}

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ ok: true, service: "email-relay" });
  }

  if (request.method === "POST" && url.pathname === "/v1/send") {
    let clients;
    try {
      clients = parseClients(env.RELAY_CLIENTS_JSON);
    } catch (err) {
      console.error("Invalid RELAY_CLIENTS_JSON configuration", err);
      return jsonResponse({ ok: false, error: "Relay configuration error" }, 500);
    }

    const client = await authenticateRequest(request, clients);
    if (!client) {
      return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: "Request body must be valid JSON" }, 400);
    }

    const validation = validateSendPayload(rawBody);
    if (!validation.ok) {
      return jsonResponse({ ok: false, error: validation.error }, 400);
    }

    const payload = validation.value;

    if (!isFromAllowed(payload.from.email, client.allowedFrom)) {
      return jsonResponse(
        {
          ok: false,
          error: `Sender "${payload.from.email}" is not allowed for client "${client.id}"`,
        },
        403,
      );
    }

    const headers: Record<string, string> = {
      ...payload.headers,
      ...(payload.idempotencyKey ? { "X-Idempotency-Key": payload.idempotencyKey } : {}),
    };

    try {
      const result = await env.EMAIL.send({
        from: payload.from,
        to: payload.to,
        cc: payload.cc,
        bcc: payload.bcc,
        replyTo: payload.replyTo,
        subject: payload.subject,
        text: payload.text,
        html: payload.html,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        attachments: payload.attachments,
      });

      return jsonResponse(
        {
          ok: true,
          messageId: result.messageId,
          clientId: client.id,
        },
        200,
      );
    } catch (err) {
      const mapped = classifyProviderError(err);
      console.error("EMAIL.send failed", { clientId: client.id, code: mapped.code, message: mapped.message });
      return jsonResponse(
        {
          ok: false,
          code: mapped.code,
          error: mapped.message,
        },
        mapped.status,
      );
    }
  }

  return jsonResponse({ ok: false, error: "Not found" }, 404);
}

export async function handleQueue(
  batch: MessageBatch<EmailEventMessage>,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const clients = parseClients(env.RELAY_CLIENTS_JSON);

  for (const message of batch.messages) {
    const event = message.body;
    const client = findClientForEvent(event, clients);

    if (!client) {
      message.ack();
      continue;
    }

    try {
      await forwardEmailEvent(event, client, fetchImpl);
      message.ack();
    } catch (err) {
      console.error("Failed to forward email event webhook", {
        clientId: client.id,
        eventType: event.type,
        err,
      });
      message.retry();
    }
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },

  queue(batch: MessageBatch<EmailEventMessage>, env: Env): Promise<void> {
    return handleQueue(batch, env);
  },
} satisfies ExportedHandler<Env, EmailEventMessage>;
