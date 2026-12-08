export type TokenScope = 'mail.read' | 'mail.draft' | 'mail.schedule' | 'mail.send';

export const ALL_SCOPES: readonly TokenScope[] = [
  'mail.read',
  'mail.draft',
  'mail.schedule',
  'mail.send',
] as const;

export type OutboxStatus =
  | 'draft'
  | 'pending_approval'
  | 'scheduled'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'rejected';

export interface AccountRecord {
  id: string;
  label: string;
  display_name: string;
  email: string;
  imap_host: string;
  imap_port: number;
  imap_secure: number;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: number;
  username: string;
  encrypted_password: string;
  last_synced_at: string | null;
  created_at: string;
}

export interface PublicAccount {
  id: string;
  label: string;
  display_name: string;
  email: string;
  imap_host: string;
  imap_port: number;
  imap_secure: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  username: string;
  last_synced_at: string | null;
  created_at: string;
}

export interface MessageRecord {
  id: string;
  account_id: string;
  folder: string;
  uid: number;
  message_id: string | null;
  from_addr: string;
  to_addr: string;
  cc_addr: string;
  subject: string;
  snippet: string;
  text_body: string;
  html_body: string;
  is_read: number;
  received_at: string;
  created_at: string;
}

export interface OutboxAttachment {
  id: string;
  outbox_id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

export interface OutboxAttachmentRecord extends OutboxAttachment {
  storage_path: string;
}

export interface OutboxRecord {
  id: string;
  account_id: string;
  to_addr: string;
  cc_addr: string;
  bcc_addr: string;
  subject: string;
  body_text: string;
  body_html: string;
  status: OutboxStatus;
  scheduled_for: string | null;
  timezone: string;
  created_by: string;
  approved_by: string | null;
  approved_at: string | null;
  sent_at: string | null;
  smtp_message_id: string | null;
  error_message: string | null;
  attempt_count: number;
  next_attempt_at: string | null;
  attachments: OutboxAttachment[];
  created_at: string;
  updated_at: string;
}

export interface ApiTokenRecord {
  id: string;
  name: string;
  token_prefix: string;
  token_hash: string;
  scopes: string; // JSON array of TokenScope
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface PublicApiToken {
  id: string;
  name: string;
  token_prefix: string;
  scopes: TokenScope[];
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface AuditLogRecord {
  id: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string | null;
  details: string;
  created_at: string;
}
