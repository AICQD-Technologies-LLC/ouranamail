import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  AccountRecord,
  ApiTokenRecord,
  AuditLogRecord,
  MessageRecord,
  OutboxRecord,
  OutboxStatus,
  PublicAccount,
  PublicApiToken,
  TokenScope,
} from '../types.js';
import { encryptSecret, generateApiToken, hashApiToken } from '../crypto/secrets.js';

export const STUCK_SENDING_ERROR_MESSAGE =
  'Interrupted during send; not retried automatically to avoid duplicates. Review and re-approve.';

export class OuranaMailDB {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL,
        imap_host TEXT NOT NULL,
        imap_port INTEGER NOT NULL DEFAULT 993,
        imap_secure INTEGER NOT NULL DEFAULT 1,
        smtp_host TEXT NOT NULL,
        smtp_port INTEGER NOT NULL DEFAULT 465,
        smtp_secure INTEGER NOT NULL DEFAULT 1,
        username TEXT NOT NULL,
        encrypted_password TEXT NOT NULL,
        last_synced_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        folder TEXT NOT NULL DEFAULT 'INBOX',
        uid INTEGER NOT NULL,
        message_id TEXT,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        cc_addr TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        snippet TEXT NOT NULL DEFAULT '',
        text_body TEXT NOT NULL DEFAULT '',
        html_body TEXT NOT NULL DEFAULT '',
        is_read INTEGER NOT NULL DEFAULT 0,
        received_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(account_id, folder, uid)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_account_received
        ON messages(account_id, folder, received_at DESC);

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        to_addr TEXT NOT NULL,
        cc_addr TEXT NOT NULL DEFAULT '',
        bcc_addr TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        body_text TEXT NOT NULL DEFAULT '',
        body_html TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        scheduled_for TEXT,
        timezone TEXT NOT NULL DEFAULT 'America/Chicago',
        created_by TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        sent_at TEXT,
        smtp_message_id TEXT,
        error_message TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_status_sched
        ON outbox(status, scheduled_for);

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_prefix TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
    `);

    // Guarded ALTER TABLE migrations for existing databases
    const columns = this.db
      .prepare('PRAGMA table_info(outbox)')
      .all() as unknown as Array<{ name: string }>;
    const colNames = new Set(columns.map((c) => c.name));

    if (!colNames.has('attempt_count')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!colNames.has('next_attempt_at')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN next_attempt_at TEXT;');
    }

    // One-time normalization of existing scheduled_for timestamps to canonical UTC ISO strings
    this.normalizeExistingScheduledTimestamps();
  }

  public normalizeExistingScheduledTimestamps(): number {
    const rows = this.db
      .prepare('SELECT id, scheduled_for FROM outbox WHERE scheduled_for IS NOT NULL')
      .all() as unknown as Array<{ id: string; scheduled_for: string }>;

    let updated = 0;
    const stmt = this.db.prepare('UPDATE outbox SET scheduled_for = ? WHERE id = ?');
    for (const row of rows) {
      const trimmed = row.scheduled_for.trim();
      if (trimmed === '') {
        stmt.run(null, row.id);
        updated += 1;
        continue;
      }
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) {
        const canonical = new Date(parsed).toISOString();
        if (canonical !== row.scheduled_for) {
          stmt.run(canonical, row.id);
          updated += 1;
        }
      }
    }
    return updated;
  }

  public close(): void {
    this.db.close();
  }

  // ---------- Accounts ----------

  public toPublicAccount(row: AccountRecord): PublicAccount {
    return {
      id: row.id,
      label: row.label,
      display_name: row.display_name,
      email: row.email,
      imap_host: row.imap_host,
      imap_port: row.imap_port,
      imap_secure: Boolean(row.imap_secure),
      smtp_host: row.smtp_host,
      smtp_port: row.smtp_port,
      smtp_secure: Boolean(row.smtp_secure),
      username: row.username,
      last_synced_at: row.last_synced_at,
      created_at: row.created_at,
    };
  }

  public createAccount(input: {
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
    password: string;
  }): PublicAccount {
    const id = `acc_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const encrypted = encryptSecret(input.password);
    this.db
      .prepare(
        `INSERT INTO accounts (
          id, label, display_name, email, imap_host, imap_port, imap_secure,
          smtp_host, smtp_port, smtp_secure, username, encrypted_password, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.label,
        input.display_name,
        input.email,
        input.imap_host,
        input.imap_port,
        input.imap_secure ? 1 : 0,
        input.smtp_host,
        input.smtp_port,
        input.smtp_secure ? 1 : 0,
        input.username,
        encrypted,
        now
      );
    const created = this.getAccountInternal(id)!;
    return this.toPublicAccount(created);
  }

  public listAccounts(): PublicAccount[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY created_at ASC')
      .all() as unknown as AccountRecord[];
    return rows.map((r) => this.toPublicAccount(r));
  }

  public getAccountInternal(id: string): AccountRecord | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(id) as unknown as AccountRecord | undefined;
    return row ?? null;
  }

  public deleteAccount(id: string): boolean {
    const res = this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  public markAccountSynced(id: string): void {
    this.db
      .prepare('UPDATE accounts SET last_synced_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  // ---------- Messages ----------

  public upsertMessage(msg: {
    account_id: string;
    folder: string;
    uid: number;
    message_id?: string | null;
    from_addr: string;
    to_addr: string;
    cc_addr?: string;
    subject: string;
    snippet?: string;
    text_body?: string;
    html_body?: string;
    is_read?: boolean;
    received_at: string;
  }): MessageRecord {
    const id = `msg_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const snippet =
      msg.snippet ??
      (msg.text_body ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);

    this.db
      .prepare(
        `INSERT INTO messages (
          id, account_id, folder, uid, message_id, from_addr, to_addr, cc_addr,
          subject, snippet, text_body, html_body, is_read, received_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, folder, uid) DO UPDATE SET
          from_addr = excluded.from_addr,
          to_addr = excluded.to_addr,
          cc_addr = excluded.cc_addr,
          subject = excluded.subject,
          snippet = excluded.snippet,
          text_body = excluded.text_body,
          html_body = excluded.html_body,
          is_read = excluded.is_read,
          received_at = excluded.received_at`
      )
      .run(
        id,
        msg.account_id,
        msg.folder,
        msg.uid,
        msg.message_id ?? null,
        msg.from_addr,
        msg.to_addr,
        msg.cc_addr ?? '',
        msg.subject,
        snippet,
        msg.text_body ?? '',
        msg.html_body ?? '',
        msg.is_read ? 1 : 0,
        msg.received_at,
        now
      );

    return this.db
      .prepare('SELECT * FROM messages WHERE account_id = ? AND folder = ? AND uid = ?')
      .get(msg.account_id, msg.folder, msg.uid) as unknown as MessageRecord;
  }

  public listMessages(opts: {
    account_id?: string;
    folder?: string;
    query?: string;
    unread_only?: boolean;
    limit?: number;
  }): MessageRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.account_id) {
      clauses.push('account_id = ?');
      params.push(opts.account_id);
    }
    if (opts.folder) {
      clauses.push('folder = ?');
      params.push(opts.folder);
    }
    if (opts.unread_only) {
      clauses.push('is_read = 0');
    }
    if (opts.query && opts.query.trim()) {
      clauses.push(
        '(subject LIKE ? OR from_addr LIKE ? OR to_addr LIKE ? OR text_body LIKE ?)'
      );
      const pattern = `%${opts.query.trim()}%`;
      params.push(pattern, pattern, pattern, pattern);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    params.push(limit);

    return this.db
      .prepare(
        `SELECT * FROM messages ${where} ORDER BY received_at DESC LIMIT ?`
      )
      .all(...params) as unknown as MessageRecord[];
  }

  public getMessage(id: string): MessageRecord | null {
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(id) as unknown as MessageRecord | undefined;
    return row ?? null;
  }

  public setMessageRead(id: string, isRead: boolean): boolean {
    const res = this.db
      .prepare('UPDATE messages SET is_read = ? WHERE id = ?')
      .run(isRead ? 1 : 0, id);
    return Number(res.changes) > 0;
  }

  // ---------- Outbox (Drafts / AI Approvals / Scheduled / Sent) ----------

  public createOutboxItem(input: {
    account_id: string;
    to_addr: string;
    cc_addr?: string;
    bcc_addr?: string;
    subject: string;
    body_text: string;
    body_html?: string;
    status: OutboxStatus;
    scheduled_for?: string | null;
    timezone?: string;
    created_by: string;
    approved_by?: string | null;
  }): OutboxRecord {
    const id = `out_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const approvedAt = input.approved_by ? now : null;
    const normalizedSchedule =
      input.scheduled_for && input.scheduled_for.trim() !== ''
        ? new Date(input.scheduled_for).toISOString()
        : null;

    this.db
      .prepare(
        `INSERT INTO outbox (
          id, account_id, to_addr, cc_addr, bcc_addr, subject, body_text, body_html,
          status, scheduled_for, timezone, created_by, approved_by, approved_at,
          attempt_count, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`
      )
      .run(
        id,
        input.account_id,
        input.to_addr,
        input.cc_addr ?? '',
        input.bcc_addr ?? '',
        input.subject,
        input.body_text,
        input.body_html ?? '',
        input.status,
        normalizedSchedule,
        input.timezone ?? 'America/Chicago',
        input.created_by,
        input.approved_by ?? null,
        approvedAt,
        now,
        now
      );
    return this.getOutboxItem(id)!;
  }

  public getOutboxItem(id: string): OutboxRecord | null {
    const row = this.db
      .prepare('SELECT * FROM outbox WHERE id = ?')
      .get(id) as unknown as OutboxRecord | undefined;
    return row ?? null;
  }

  public listOutbox(opts?: {
    account_id?: string;
    status?: OutboxStatus | OutboxStatus[];
    limit?: number;
  }): OutboxRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.account_id) {
      clauses.push('account_id = ?');
      params.push(opts.account_id);
    }
    if (opts?.status) {
      if (Array.isArray(opts.status)) {
        const placeholders = opts.status.map(() => '?').join(', ');
        clauses.push(`status IN (${placeholders})`);
        params.push(...opts.status);
      } else {
        clauses.push('status = ?');
        params.push(opts.status);
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 300);
    params.push(limit);

    return this.db
      .prepare(`SELECT * FROM outbox ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as OutboxRecord[];
  }

  public updateOutboxItem(
    id: string,
    patch: Partial<{
      to_addr: string;
      cc_addr: string;
      bcc_addr: string;
      subject: string;
      body_text: string;
      body_html: string;
      status: OutboxStatus;
      scheduled_for: string | null;
      timezone: string;
      approved_by: string | null;
      approved_at: string | null;
      sent_at: string | null;
      smtp_message_id: string | null;
      error_message: string | null;
      attempt_count: number;
      next_attempt_at: string | null;
    }>
  ): OutboxRecord | null {
    const existing = this.getOutboxItem(id);
    if (!existing) return null;

    let normalizedSchedule = existing.scheduled_for;
    if (patch.scheduled_for !== undefined) {
      normalizedSchedule =
        patch.scheduled_for && patch.scheduled_for.trim() !== ''
          ? new Date(patch.scheduled_for).toISOString()
          : null;
    }

    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    );

    const merged = {
      ...existing,
      ...cleanPatch,
      scheduled_for: normalizedSchedule,
      updated_at: new Date().toISOString(),
    };

    this.db
      .prepare(
        `UPDATE outbox SET
          to_addr = ?, cc_addr = ?, bcc_addr = ?, subject = ?,
          body_text = ?, body_html = ?, status = ?, scheduled_for = ?,
          timezone = ?, approved_by = ?, approved_at = ?, sent_at = ?,
          smtp_message_id = ?, error_message = ?, attempt_count = ?,
          next_attempt_at = ?, updated_at = ?
        WHERE id = ?`
      )
      .run(
        merged.to_addr,
        merged.cc_addr,
        merged.bcc_addr,
        merged.subject,
        merged.body_text,
        merged.body_html,
        merged.status,
        merged.scheduled_for,
        merged.timezone,
        merged.approved_by,
        merged.approved_at,
        merged.sent_at,
        merged.smtp_message_id,
        merged.error_message,
        merged.attempt_count,
        merged.next_attempt_at,
        merged.updated_at,
        id
      );

    return this.getOutboxItem(id);
  }

  public deleteOutboxItem(id: string): boolean {
    const res = this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  public recoverStuckSendingEmails(
    nowIso = new Date().toISOString(),
    maxAgeMs = 10 * 60_000
  ): number {
    const cutoffIso = new Date(Date.parse(nowIso) - maxAgeMs).toISOString();
    const stuck = this.db
      .prepare(
        `SELECT id, to_addr FROM outbox
         WHERE status = 'sending' AND updated_at < ?`
      )
      .all(cutoffIso) as unknown as Array<{ id: string; to_addr: string }>;

    for (const row of stuck) {
      this.db
        .prepare(
          `UPDATE outbox
           SET status = 'failed', error_message = ?, next_attempt_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'sending'`
        )
        .run(STUCK_SENDING_ERROR_MESSAGE, nowIso, row.id);
      this.logAudit({
        actor: 'scheduler',
        action: 'email.stuck_recovered',
        target_type: 'outbox',
        target_id: row.id,
        details: `Marked failed after >10m in sending state (to ${row.to_addr})`,
      });
    }
    return stuck.length;
  }

  public claimDueScheduledEmails(nowIso = new Date().toISOString()): OutboxRecord[] {
    const due = this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE status = 'scheduled'
           AND (
             (next_attempt_at IS NULL AND (scheduled_for IS NULL OR scheduled_for <= ?))
             OR (next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
           )
         ORDER BY COALESCE(next_attempt_at, scheduled_for) ASC
         LIMIT 20`
      )
      .all(nowIso, nowIso) as unknown as OutboxRecord[];

    const claimed: OutboxRecord[] = [];
    for (const item of due) {
      const res = this.db
        .prepare(
          `UPDATE outbox SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'scheduled'`
        )
        .run(nowIso, item.id);
      if (Number(res.changes) === 1) {
        claimed.push({ ...item, status: 'sending', updated_at: nowIso });
      }
    }
    return claimed;
  }

  // ---------- Scoped API / MCP Tokens ----------

  private toPublicToken(row: ApiTokenRecord): PublicApiToken {
    return {
      id: row.id,
      name: row.name,
      token_prefix: row.token_prefix,
      scopes: JSON.parse(row.scopes) as TokenScope[],
      last_used_at: row.last_used_at,
      revoked_at: row.revoked_at,
      created_at: row.created_at,
    };
  }

  public createApiToken(
    name: string,
    scopes: TokenScope[]
  ): { record: PublicApiToken; plaintextToken: string } {
    const id = `tok_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const { token, prefix, hash } = generateApiToken();

    this.db
      .prepare(
        `INSERT INTO api_tokens (id, name, token_prefix, token_hash, scopes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, name, prefix, hash, JSON.stringify(scopes), now);

    const row = this.db
      .prepare('SELECT * FROM api_tokens WHERE id = ?')
      .get(id) as unknown as ApiTokenRecord;

    return { record: this.toPublicToken(row), plaintextToken: token };
  }

  public listApiTokens(): PublicApiToken[] {
    const rows = this.db
      .prepare('SELECT * FROM api_tokens ORDER BY created_at DESC')
      .all() as unknown as ApiTokenRecord[];
    return rows.map((r) => this.toPublicToken(r));
  }

  public verifyApiToken(plaintext: string): PublicApiToken | null {
    const hash = hashApiToken(plaintext);
    const row = this.db
      .prepare('SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hash) as unknown as ApiTokenRecord | undefined;
    if (!row) return null;

    this.db
      .prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
      .run(new Date().toISOString(), row.id);

    return this.toPublicToken(row);
  }

  public revokeApiToken(id: string): boolean {
    const res = this.db
      .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), id);
    return Number(res.changes) > 0;
  }

  // ---------- Audit Logs ----------

  public logAudit(entry: {
    actor: string;
    action: string;
    target_type: string;
    target_id?: string | null;
    details?: string;
  }): void {
    const id = `aud_${crypto.randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, actor, action, target_type, target_id, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        entry.actor,
        entry.action,
        entry.target_type,
        entry.target_id ?? null,
        entry.details ?? '',
        new Date().toISOString()
      );
  }

  public listAuditLogs(limit = 50): AuditLogRecord[] {
    return this.db
      .prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 200)) as unknown as AuditLogRecord[];
  }
}
