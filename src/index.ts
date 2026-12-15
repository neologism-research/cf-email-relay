import { handleAdminRequest } from "./admin";
import { extractBearerToken, isFromAllowed } from "./auth";
import { findEnabledClientByToken, listClients, recordSendLog } from "./db";
import type {
  CloudflareEmailAddress,
  EmailAddress,
  EmailEventMessage,
  Env,
} from "./types";

function toCloudflareAddress(addr: EmailAddress): CloudflareEmailAddress {
  return addr.name ? { email: addr.email, name: addr.name } : addr.email;
}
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

  if (url.pathname.startsWith("/admin/api/")) {
    return handleAdminRequest(request, env);
  }

  if (request.method === "POST" && url.pathname === "/v1/send") {
    const token = extractBearerToken(request);
    if (!token) {
      return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
    }

    const client = await findEnabledClientByToken(env.DB, token);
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

    const toAddresses = payload.to.map((addr) => addr.email);

    try {
      const result = await env.EMAIL.send({
        from: toCloudflareAddress(payload.from),
        to: payload.to.map(toCloudflareAddress),
        cc: payload.cc?.map(toCloudflareAddress),
        bcc: payload.bcc?.map(toCloudflareAddress),
        replyTo: payload.replyTo ? toCloudflareAddress(payload.replyTo) : undefined,
        subject: payload.subject,
        text: payload.text,
        html: payload.html,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        attachments: payload.attachments,
      });

      await recordSendLog(env.DB, {
        clientId: client.id,
        fromAddress: payload.from.email,
        toAddresses,
        subject: payload.subject,
        status: "sent",
        messageId: result.messageId,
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
      console.error("EMAIL.send failed", {
        clientId: client.id,
        code: mapped.code,
        message: mapped.message,
      });

      await recordSendLog(env.DB, {
        clientId: client.id,
        fromAddress: payload.from.email,
        toAddresses,
        subject: payload.subject,
        status: "failed",
        error: mapped.message,
      });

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

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return jsonResponse({ ok: false, error: "Not found" }, 404);
}

export async function handleQueue(
  batch: MessageBatch<EmailEventMessage>,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const clients = (await listClients(env.DB)).filter((client) => client.enabled);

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
