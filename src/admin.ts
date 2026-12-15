import { authenticateAdmin, isFromAllowed } from "./auth";
import {
  createClient,
  deleteClient,
  getClientById,
  listClients,
  listSendLogs,
  recordSendLog,
  rotateClientToken,
  updateClient,
} from "./db";
import type { Env } from "./types";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function normalizeAllowedFrom(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const cleaned = input
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item.includes("@"));
  return cleaned.length > 0 ? [...new Set(cleaned)] : null;
}

export async function handleAdminRequest(request: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_TOKEN) {
    return json({ ok: false, error: "ADMIN_TOKEN secret is not configured" }, 503);
  }

  const authorized = await authenticateAdmin(request, env.ADMIN_TOKEN);
  if (!authorized) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "GET" && path === "/admin/api/me") {
    return json({ ok: true });
  }

  if (method === "GET" && path === "/admin/api/clients") {
    const clients = await listClients(env.DB);
    return json({ ok: true, clients });
  }

  if (method === "POST" && path === "/admin/api/clients") {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const allowedFrom = normalizeAllowedFrom(body.allowedFrom);

    if (!SLUG_RE.test(id)) {
      return json(
        { ok: false, error: "Client id must be 2–40 lowercase letters, digits, - or _" },
        400,
      );
    }
    if (!name) {
      return json({ ok: false, error: "Client name is required" }, 400);
    }
    if (!allowedFrom) {
      return json(
        { ok: false, error: "At least one allowedFrom pattern (e.g. *@example.com) is required" },
        400,
      );
    }

    const existing = await getClientById(env.DB, id);
    if (existing) {
      return json({ ok: false, error: `Client "${id}" already exists` }, 409);
    }

    const created = await createClient(env.DB, {
      id,
      name,
      allowedFrom,
      webhookUrl: typeof body.webhookUrl === "string" ? body.webhookUrl : undefined,
      webhookSecret: typeof body.webhookSecret === "string" ? body.webhookSecret : undefined,
    });

    return json({ ok: true, ...created }, 201);
  }

  const rotateMatch = /^\/admin\/api\/clients\/([^/]+)\/rotate-token$/.exec(path);
  if (method === "POST" && rotateMatch?.[1]) {
    const id = decodeURIComponent(rotateMatch[1]);
    const rotated = await rotateClientToken(env.DB, id);
    if (!rotated) {
      return json({ ok: false, error: "Client not found" }, 404);
    }
    return json({ ok: true, ...rotated });
  }

  const clientMatch = /^\/admin\/api\/clients\/([^/]+)$/.exec(path);
  if (clientMatch?.[1]) {
    const id = decodeURIComponent(clientMatch[1]);

    if (method === "PATCH") {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const allowedFrom =
        body.allowedFrom !== undefined ? normalizeAllowedFrom(body.allowedFrom) : undefined;
      if (body.allowedFrom !== undefined && !allowedFrom) {
        return json({ ok: false, error: "allowedFrom must have at least one valid pattern" }, 400);
      }

      const updated = await updateClient(env.DB, id, {
        name: typeof body.name === "string" ? body.name.trim() : undefined,
        allowedFrom: allowedFrom ?? undefined,
        webhookUrl:
          body.webhookUrl === null
            ? null
            : typeof body.webhookUrl === "string"
              ? body.webhookUrl
              : undefined,
        webhookSecret:
          body.webhookSecret === null
            ? null
            : typeof body.webhookSecret === "string"
              ? body.webhookSecret
              : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      });

      if (!updated) {
        return json({ ok: false, error: "Client not found" }, 404);
      }
      return json({ ok: true, client: updated });
    }

    if (method === "DELETE") {
      const deleted = await deleteClient(env.DB, id);
      if (!deleted) {
        return json({ ok: false, error: "Client not found" }, 404);
      }
      return json({ ok: true });
    }
  }

  if (method === "GET" && path === "/admin/api/logs") {
    const limitParam = Number(url.searchParams.get("limit") ?? "50");
    const logs = await listSendLogs(env.DB, Number.isFinite(limitParam) ? limitParam : 50);
    return json({ ok: true, logs });
  }

  if (method === "POST" && path === "/admin/api/test-send") {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
    const from = typeof body.from === "string" ? body.from.trim() : "";
    const to = typeof body.to === "string" ? body.to.trim() : "";
    const subject =
      typeof body.subject === "string" && body.subject.trim().length > 0
        ? body.subject.trim()
        : "Test email from email-relay";
    const text =
      typeof body.text === "string" && body.text.trim().length > 0
        ? body.text.trim()
        : "This is a test email sent from the email-relay admin console.";

    const client = await getClientById(env.DB, clientId);
    if (!client) {
      return json({ ok: false, error: "Client not found" }, 404);
    }
    if (!isFromAllowed(from, client.allowedFrom)) {
      return json(
        { ok: false, error: `Sender "${from}" is not in client "${client.id}" allowedFrom` },
        403,
      );
    }
    if (!to.includes("@")) {
      return json({ ok: false, error: "Valid recipient email is required" }, 400);
    }

    try {
      const result = await env.EMAIL.send({
        from: client.name ? { email: from, name: client.name } : from,
        to: [to],
        subject,
        text,
      });

      await recordSendLog(env.DB, {
        clientId: client.id,
        fromAddress: from,
        toAddresses: [to],
        subject,
        status: "sent",
        messageId: result.messageId,
      });

      return json({ ok: true, messageId: result.messageId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await recordSendLog(env.DB, {
        clientId: client.id,
        fromAddress: from,
        toAddresses: [to],
        subject,
        status: "failed",
        error: message,
      });
      return json({ ok: false, error: message }, 502);
    }
  }

  return json({ ok: false, error: "Not found" }, 404);
}
