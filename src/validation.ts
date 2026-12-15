import type { EmailAddress, EmailAttachment, SendEmailPayload } from "./types";

const MAX_RECIPIENTS = 50;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function normalizeAddress(input: unknown, field: string): ValidationResult<EmailAddress> {
  if (typeof input === "string") {
    const email = input.trim();
    if (!BASIC_EMAIL_RE.test(email)) {
      return { ok: false, error: `Invalid email address in "${field}"` };
    }
    return { ok: true, value: { email } };
  }

  if (typeof input === "object" && input !== null) {
    const rec = input as Record<string, unknown>;
    if (typeof rec.email !== "string" || !BASIC_EMAIL_RE.test(rec.email.trim())) {
      return { ok: false, error: `Invalid email address in "${field}.email"` };
    }
    const email = rec.email.trim();
    if (rec.name !== undefined) {
      if (typeof rec.name !== "string") {
        return { ok: false, error: `"${field}.name" must be a string` };
      }
      const name = rec.name.trim();
      return { ok: true, value: name.length > 0 ? { email, name } : { email } };
    }
    return { ok: true, value: { email } };
  }

  return { ok: false, error: `"${field}" must be an email string or { email, name }` };
}

function normalizeAddressList(input: unknown, field: string): ValidationResult<EmailAddress[]> {
  const items = Array.isArray(input) ? input : [input];
  if (items.length === 0) {
    return { ok: false, error: `"${field}" must not be empty` };
  }

  const normalized: EmailAddress[] = [];
  for (const item of items) {
    const result = normalizeAddress(item, field);
    if (!result.ok) return result;
    normalized.push(result.value);
  }
  return { ok: true, value: normalized };
}

function normalizeHeaders(input: unknown): ValidationResult<Record<string, string>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, error: '"headers" must be a flat string-to-string object' };
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string") {
      return { ok: false, error: `Header "${key}" must be a string` };
    }
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      return { ok: false, error: `Header "${key}" contains invalid newline characters` };
    }
    headers[key] = value;
  }
  return { ok: true, value: headers };
}

function normalizeAttachments(input: unknown): ValidationResult<EmailAttachment[]> {
  if (!Array.isArray(input)) {
    return { ok: false, error: '"attachments" must be an array' };
  }

  const attachments: EmailAttachment[] = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) {
      return { ok: false, error: "Each attachment must be an object" };
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.filename !== "string" ||
      rec.filename.trim().length === 0 ||
      typeof rec.content !== "string" ||
      typeof rec.type !== "string" ||
      rec.type.trim().length === 0
    ) {
      return {
        ok: false,
        error: "Each attachment requires non-empty filename, content, and type strings",
      };
    }

    const disposition = rec.disposition;
    if (
      disposition !== undefined &&
      disposition !== "attachment" &&
      disposition !== "inline"
    ) {
      return { ok: false, error: 'Attachment disposition must be "attachment" or "inline"' };
    }

    attachments.push({
      filename: rec.filename.trim(),
      content: rec.content,
      type: rec.type.trim(),
      disposition,
      contentId: typeof rec.contentId === "string" ? rec.contentId.trim() : undefined,
    });
  }

  return { ok: true, value: attachments };
}

export function validateSendPayload(body: unknown): ValidationResult<SendEmailPayload> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  const rec = body as Record<string, unknown>;

  const fromResult = normalizeAddress(rec.from, "from");
  if (!fromResult.ok) return fromResult;

  if (rec.to === undefined) {
    return { ok: false, error: '"to" is required' };
  }
  const toResult = normalizeAddressList(rec.to, "to");
  if (!toResult.ok) return toResult;

  let cc: EmailAddress[] | undefined;
  if (rec.cc !== undefined) {
    const ccResult = normalizeAddressList(rec.cc, "cc");
    if (!ccResult.ok) return ccResult;
    cc = ccResult.value;
  }

  let bcc: EmailAddress[] | undefined;
  if (rec.bcc !== undefined) {
    const bccResult = normalizeAddressList(rec.bcc, "bcc");
    if (!bccResult.ok) return bccResult;
    bcc = bccResult.value;
  }

  const totalRecipients = toResult.value.length + (cc?.length ?? 0) + (bcc?.length ?? 0);
  if (totalRecipients > MAX_RECIPIENTS) {
    return {
      ok: false,
      error: `Total recipients (${totalRecipients}) exceeds limit of ${MAX_RECIPIENTS}`,
    };
  }

  let replyTo: EmailAddress | undefined;
  if (rec.replyTo !== undefined) {
    const replyToResult = normalizeAddress(rec.replyTo, "replyTo");
    if (!replyToResult.ok) return replyToResult;
    replyTo = replyToResult.value;
  }

  if (typeof rec.subject !== "string" || rec.subject.trim().length === 0) {
    return { ok: false, error: '"subject" must be a non-empty string' };
  }
  if (/[\r\n]/.test(rec.subject)) {
    return { ok: false, error: '"subject" must not contain newline characters' };
  }

  const text = typeof rec.text === "string" ? rec.text : undefined;
  const html = typeof rec.html === "string" ? rec.html : undefined;
  if (rec.text !== undefined && text === undefined) {
    return { ok: false, error: '"text" must be a string' };
  }
  if (rec.html !== undefined && html === undefined) {
    return { ok: false, error: '"html" must be a string' };
  }
  if (!text && !html) {
    return { ok: false, error: 'At least one of "text" or "html" is required' };
  }

  let headers: Record<string, string> | undefined;
  if (rec.headers !== undefined) {
    const headersResult = normalizeHeaders(rec.headers);
    if (!headersResult.ok) return headersResult;
    headers = headersResult.value;
  }

  let attachments: EmailAttachment[] | undefined;
  if (rec.attachments !== undefined) {
    const attachmentsResult = normalizeAttachments(rec.attachments);
    if (!attachmentsResult.ok) return attachmentsResult;
    attachments = attachmentsResult.value;
  }

  const idempotencyKey =
    typeof rec.idempotencyKey === "string" && rec.idempotencyKey.trim().length > 0
      ? rec.idempotencyKey.trim()
      : undefined;

  return {
    ok: true,
    value: {
      from: fromResult.value,
      to: toResult.value,
      cc,
      bcc,
      replyTo,
      subject: rec.subject.trim(),
      text,
      html,
      headers,
      attachments,
      idempotencyKey,
    },
  };
}
