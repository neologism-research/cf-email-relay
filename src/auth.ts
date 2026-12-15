import type { RelayClient } from "./types";

const encoder = new TextEncoder();

async function sha256(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return new Uint8Array(digest);
}

/**
 * Constant-time string comparison by comparing SHA-256 digests so
 * length differences do not leak timing information.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256(a), sha256(b)]);
  if (hashA.length !== hashB.length) return false;

  let diff = 0;
  for (let i = 0; i < hashA.length; i++) {
    diff |= (hashA[i] ?? 0) ^ (hashB[i] ?? 0);
  }
  return diff === 0;
}

export function parseClients(raw: string | undefined): RelayClient[] {
  if (!raw || raw.trim().length === 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("RELAY_CLIENTS_JSON is not valid JSON");
  }

  if (!Array.isArray(parsed)) {
    throw new Error("RELAY_CLIENTS_JSON must be a JSON array");
  }

  const clients: RelayClient[] = [];
  for (const entry of parsed) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as Record<string, unknown>).id !== "string" ||
      typeof (entry as Record<string, unknown>).token !== "string" ||
      !Array.isArray((entry as Record<string, unknown>).allowedFrom)
    ) {
      throw new Error("Each RELAY_CLIENTS_JSON entry must have id, token, and allowedFrom[]");
    }

    const record = entry as Record<string, unknown>;
    const allowedFrom = (record.allowedFrom as unknown[])
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase());

    clients.push({
      id: (record.id as string).trim(),
      token: record.token as string,
      allowedFrom,
      webhookUrl: typeof record.webhookUrl === "string" ? record.webhookUrl.trim() : undefined,
      webhookSecret:
        typeof record.webhookSecret === "string" ? record.webhookSecret : undefined,
    });
  }

  return clients;
}

export async function authenticateRequest(
  request: Request,
  clients: readonly RelayClient[],
): Promise<RelayClient | null> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  if (!token) return null;

  let matched: RelayClient | null = null;
  for (const client of clients) {
    if (client.token.length > 0 && (await timingSafeEqual(token, client.token))) {
      matched = client;
    }
  }

  return matched;
}

/**
 * Matches an email address against exact ("noreply@s7y.ai") or
 * domain-wildcard ("*@s7y.ai") patterns.
 */
export function isFromAllowed(email: string, allowedFrom: readonly string[]): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === normalized.length - 1) return false;

  const domain = normalized.slice(atIndex + 1);

  for (const pattern of allowedFrom) {
    const rule = pattern.trim().toLowerCase();
    if (rule === normalized) return true;
    if (rule.startsWith("*@") && rule.slice(2) === domain) return true;
  }

  return false;
}
