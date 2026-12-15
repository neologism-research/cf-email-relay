const encoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string): Promise<string> {
  return bytesToHex(await sha256Bytes(value));
}

export function generateSecret(prefix: string): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `${prefix}_${bytesToHex(bytes)}`;
}

/**
 * Constant-time string comparison by comparing SHA-256 digests so
 * length differences do not leak timing information.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  if (hashA.length !== hashB.length) return false;

  let diff = 0;
  for (let i = 0; i < hashA.length; i++) {
    diff |= (hashA[i] ?? 0) ^ (hashB[i] ?? 0);
  }
  return diff === 0;
}

export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export async function authenticateAdmin(
  request: Request,
  adminToken: string | undefined,
): Promise<boolean> {
  if (!adminToken || adminToken.trim().length === 0) return false;
  const presented = extractBearerToken(request);
  if (!presented) return false;
  return timingSafeEqual(presented, adminToken.trim());
}

/**
 * Matches an email address against exact ("noreply@example.com") or
 * domain-wildcard ("*@example.com") patterns.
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
