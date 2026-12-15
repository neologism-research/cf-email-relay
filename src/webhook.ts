import { isFromAllowed } from "./auth";
import type { EmailEventMessage, RelayClient } from "./types";

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Signs `"{timestamp}.{body}"` with HMAC-SHA256 using the client's `webhookSecret`.
 */
export async function signWebhookPayload(
  secret: string,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${rawBody}`));
  return `v1=${toHex(new Uint8Array(sig))}`;
}

export function findClientForEvent(
  event: EmailEventMessage,
  clients: readonly RelayClient[],
): RelayClient | undefined {
  if (!event.from) return undefined;
  return clients.find((client) => client.webhookUrl && isFromAllowed(event.from!, client.allowedFrom));
}

export async function forwardEmailEvent(
  event: EmailEventMessage,
  client: RelayClient,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!client.webhookUrl) return;

  const timestamp = String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify({
    clientId: client.id,
    event,
  });

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-relay-timestamp": timestamp,
    "x-relay-event": event.type,
  };

  if (client.webhookSecret) {
    headers["x-relay-signature"] = await signWebhookPayload(
      client.webhookSecret,
      timestamp,
      rawBody,
    );
  }

  const response = await fetchImpl(client.webhookUrl, {
    method: "POST",
    headers,
    body: rawBody,
  });

  if (!response.ok) {
    throw new Error(
      `Webhook delivery to ${client.id} failed with HTTP ${response.status}`,
    );
  }
}
