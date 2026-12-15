export interface EmailAddress {
  email: string;
  name?: string;
}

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

export type CloudflareEmailAddress = string | { email: string; name: string };

export interface CloudflareSendEmailMessage {
  from: CloudflareEmailAddress;
  to: CloudflareEmailAddress[];
  cc?: CloudflareEmailAddress[];
  bcc?: CloudflareEmailAddress[];
  replyTo?: CloudflareEmailAddress;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: EmailAttachment[];
}

export interface CloudflareSendEmailResult {
  messageId: string;
}

export interface EmailSendingBinding {
  send(message: CloudflareSendEmailMessage): Promise<CloudflareSendEmailResult>;
}

export interface RelayClient {
  id: string;
  name: string;
  tokenPrefix: string;
  allowedFrom: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SendLogEntry {
  id: string;
  clientId: string;
  fromAddress: string;
  toAddresses: string[];
  subject: string;
  status: "sent" | "failed";
  messageId?: string;
  error?: string;
  createdAt: string;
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
  DB: D1Database;
  ASSETS?: Fetcher;
  /** Single Worker secret required to access `/admin/api/*` and the admin UI. */
  ADMIN_TOKEN?: string;
}
