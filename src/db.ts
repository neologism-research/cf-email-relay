import { generateSecret, sha256Hex } from "./auth";
import type { RelayClient, SendLogEntry } from "./types";

interface DbClientRow {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  allowed_from: string;
  webhook_url: string | null;
  webhook_secret: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface DbSendLogRow {
  id: string;
  client_id: string;
  from_address: string;
  to_addresses: string;
  subject: string;
  status: string;
  message_id: string | null;
  error: string | null;
  created_at: string;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function mapClient(row: DbClientRow): RelayClient {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    allowedFrom: parseJsonStringArray(row.allowed_from),
    webhookUrl: row.webhook_url ?? undefined,
    webhookSecret: row.webhook_secret ?? undefined,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSendLog(row: DbSendLogRow): SendLogEntry {
  return {
    id: row.id,
    clientId: row.client_id,
    fromAddress: row.from_address,
    toAddresses: parseJsonStringArray(row.to_addresses),
    subject: row.subject,
    status: row.status === "sent" ? "sent" : "failed",
    messageId: row.message_id ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
  };
}

export async function findEnabledClientByToken(
  db: D1Database,
  rawToken: string,
): Promise<RelayClient | null> {
  const hash = await sha256Hex(rawToken);
  const row = await db
    .prepare("SELECT * FROM clients WHERE token_hash = ? AND enabled = 1 LIMIT 1")
    .bind(hash)
    .first<DbClientRow>();

  return row ? mapClient(row) : null;
}

export async function listClients(db: D1Database): Promise<RelayClient[]> {
  const { results } = await db
    .prepare("SELECT * FROM clients ORDER BY created_at DESC")
    .all<DbClientRow>();
  return results.map(mapClient);
}

export async function getClientById(db: D1Database, id: string): Promise<RelayClient | null> {
  const row = await db
    .prepare("SELECT * FROM clients WHERE id = ? LIMIT 1")
    .bind(id)
    .first<DbClientRow>();
  return row ? mapClient(row) : null;
}

export async function createClient(
  db: D1Database,
  input: {
    id: string;
    name: string;
    allowedFrom: string[];
    webhookUrl?: string;
    webhookSecret?: string;
  },
): Promise<{ client: RelayClient; token: string }> {
  const now = new Date().toISOString();
  const token = generateSecret("er");
  const tokenHash = await sha256Hex(token);
  const tokenPrefix = token.slice(0, 11);
  const webhookUrl = input.webhookUrl?.trim() || null;
  const webhookSecret =
    input.webhookSecret?.trim() || (webhookUrl ? generateSecret("whsec") : null);

  await db
    .prepare(
      `INSERT INTO clients
        (id, name, token_hash, token_prefix, allowed_from, webhook_url, webhook_secret, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(
      input.id,
      input.name,
      tokenHash,
      tokenPrefix,
      JSON.stringify(input.allowedFrom),
      webhookUrl,
      webhookSecret,
      now,
      now,
    )
    .run();

  return {
    token,
    client: {
      id: input.id,
      name: input.name,
      tokenPrefix,
      allowedFrom: input.allowedFrom,
      webhookUrl: webhookUrl ?? undefined,
      webhookSecret: webhookSecret ?? undefined,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
  };
}

export async function updateClient(
  db: D1Database,
  id: string,
  patch: {
    name?: string;
    allowedFrom?: string[];
    webhookUrl?: string | null;
    webhookSecret?: string | null;
    enabled?: boolean;
  },
): Promise<RelayClient | null> {
  const existing = await getClientById(db, id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const name = patch.name !== undefined ? patch.name : existing.name;
  const allowedFrom = patch.allowedFrom !== undefined ? patch.allowedFrom : existing.allowedFrom;
  const webhookUrl =
    patch.webhookUrl !== undefined ? patch.webhookUrl?.trim() || null : existing.webhookUrl ?? null;
  let webhookSecret =
    patch.webhookSecret !== undefined
      ? patch.webhookSecret?.trim() || null
      : existing.webhookSecret ?? null;

  if (webhookUrl && !webhookSecret) {
    webhookSecret = generateSecret("whsec");
  }
  const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;

  await db
    .prepare(
      `UPDATE clients
       SET name = ?, allowed_from = ?, webhook_url = ?, webhook_secret = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      name,
      JSON.stringify(allowedFrom),
      webhookUrl,
      webhookSecret,
      enabled ? 1 : 0,
      now,
      id,
    )
    .run();

  return {
    ...existing,
    name,
    allowedFrom,
    webhookUrl: webhookUrl ?? undefined,
    webhookSecret: webhookSecret ?? undefined,
    enabled,
    updatedAt: now,
  };
}

export async function rotateClientToken(
  db: D1Database,
  id: string,
): Promise<{ client: RelayClient; token: string } | null> {
  const existing = await getClientById(db, id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const token = generateSecret("er");
  const tokenHash = await sha256Hex(token);
  const tokenPrefix = token.slice(0, 11);

  await db
    .prepare("UPDATE clients SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE id = ?")
    .bind(tokenHash, tokenPrefix, now, id)
    .run();

  return {
    token,
    client: {
      ...existing,
      tokenPrefix,
      updatedAt: now,
    },
  };
}

export async function deleteClient(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM clients WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function recordSendLog(
  db: D1Database,
  entry: Omit<SendLogEntry, "id" | "createdAt">,
): Promise<void> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO send_logs
        (id, client_id, from_address, to_addresses, subject, status, message_id, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      entry.clientId,
      entry.fromAddress,
      JSON.stringify(entry.toAddresses),
      entry.subject,
      entry.status,
      entry.messageId ?? null,
      entry.error ?? null,
      now,
    )
    .run();
}

export async function listSendLogs(db: D1Database, limit = 50): Promise<SendLogEntry[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  const { results } = await db
    .prepare("SELECT * FROM send_logs ORDER BY created_at DESC LIMIT ?")
    .bind(safeLimit)
    .all<DbSendLogRow>();
  return results.map(mapSendLog);
}
