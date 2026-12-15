export interface EmailAddress {
  email: string;
  name?: string;
}

export type EmailAddressInput = string | EmailAddress;

export interface EmailAttachment {
  filename: string;
  content: string;
  type: string;
  disposition?: "attachment" | "inline";
  contentId?: string;
}

export interface SendEmailPayload {
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  replyTo?: EmailAddress;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: EmailAttachment[];
  idempotencyKey?: string;
}

export interface CloudflareSendEmailMessage {
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  replyTo?: EmailAddress;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: EmailAttachment[];
}

export interface CloudflareSendEmailResult {
  messageId: string;
}

/**
 * Cloudflare Email Service `send_email` binding interface.
 */
export interface EmailSendingBinding {
  send(message: CloudflareSendEmailMessage): Promise<CloudflareSendEmailResult>;
}

export interface RelayClient {
  /** Logical application ID (e.g. "s7y", "piano-studio"). */
  id: string;
  /** Bearer token presented by the calling application. */
  token: string;
  /** Exact addresses ("noreply@s7y.ai") or domain wildcards ("*@s7y.ai"). */
  allowedFrom: string[];
  /** Optional HTTPS endpoint to receive signed delivery/bounce/complaint events. */
  webhookUrl?: string;
  /** HMAC-SHA256 signing secret for outbound webhooks to this client. */
  webhookSecret?: string;
}

export interface EmailEventMessage {
  type: string;
  messageId?: string;
  from?: string;
  to?: string | string[];
  timestamp?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface Env {
  EMAIL: EmailSendingBinding;
  /** JSON-encoded array of `RelayClient` objects stored as a Worker secret. */
  RELAY_CLIENTS_JSON?: string;
}
