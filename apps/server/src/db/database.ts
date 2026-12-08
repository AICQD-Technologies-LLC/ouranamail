import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  AccountRecord,
  ApiTokenRecord,
  AuditLogRecord,
  MessageRecord,
  OutboxAttachment,
  OutboxAttachmentRecord,
  OutboxRecord,
  OutboxStatus,
  PAIRING_ALLOWED_SCOPES,
  PairingRequestRecord,
  PairingStatus,
  PublicAccount,
  PublicApiToken,
  PublicPairingRequest,
  TokenScope,
} from '../types.js';
import { decryptSecret, encryptSecret, generateApiToken, hashApiToken } from '../crypto/secrets.js';
import {
  AttachmentError,
  getMaxTotalAttachmentBytes,
  MAX_ATTACHMENTS_PER_EMAIL,
  PreparedAttachment,
  removeAttachmentFile,
  removeOutboxAttachmentsDir,
  writeAttachmentFile,
} from '../attachments/store.js';

type OutboxRow = Omit<OutboxRecord, 'attachments'>;

export const STUCK_SENDING_ERROR_MESSAGE =
  'Interrupted during send; not retried automatically to avoid duplicates. Review and re-approve.';

export class OuranaMailDB {
  public readonly db: DatabaseSync;
  private readonly dbDir: string | null;
  private readonly attachmentsDir: string;
  private readonly cleanupAttachmentsOnClose: boolean;

  constructor(dbPath: string, options?: { attachmentsDir?: string }) {
    if (dbPath !== ':memory:') {
      const resolved = path.resolve(dbPath);
      const dir = path.dirname(resolved);
      fs.mkdirSync(dir, { recursive: true });
      this.dbDir = dir;
      this.attachmentsDir = options?.attachmentsDir ?? path.join(dir, 'attachments');
      this.cleanupAttachmentsOnClose = false;
    } else {
      this.dbDir = null;
      this.attachmentsDir =
        options?.attachmentsDir ??
        path.join(os.tmpdir(), `ouranamail-att-${crypto.randomUUID().slice(0, 12)}`);
      this.cleanupAttachmentsOnClose = !options?.attachmentsDir;
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  public getAttachmentsDir(): string {
    return this.attachmentsDir;
  }

  public getDbDir(): string | null {
    return this.dbDir;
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

      CREATE TABLE IF NOT EXISTS outbox_attachments (
        id TEXT PRIMARY KEY,
        outbox_id TEXT NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_attachments_outbox
        ON outbox_attachments(outbox_id, created_at ASC);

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

      CREATE TABLE IF NOT EXISTS pairing_requests (
        id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        requested_scopes TEXT NOT NULL,
        client_secret_hash TEXT NOT NULL,
        display_code TEXT NOT NULL,
        status TEXT NOT NULL,
        encrypted_token TEXT,
        token_id TEXT,
        approved_by TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_pairing_status_expires
        ON pairing_requests(status, expires_at);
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
    if (this.cleanupAttachmentsOnClose) {
      try {
        fs.rmSync(this.attachmentsDir, { recursive: true, force: true });
      } catch {
        // Ignore temp dir cleanup errors
      }
    }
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
    const outboxRows = this.db
      .prepare('SELECT id FROM outbox WHERE account_id = ?')
      .all(id) as unknown as Array<{ id: string }>;
    const res = this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    if (Number(res.changes) > 0) {
      for (const row of outboxRows) {
        removeOutboxAttachmentsDir(this.attachmentsDir, row.id);
      }
      return true;
    }
    return false;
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

  private toPublicAttachment(row: OutboxAttachmentRecord): OutboxAttachment {
    return {
      id: row.id,
      outbox_id: row.outbox_id,
      filename: row.filename,
      content_type: row.content_type,
      size_bytes: row.size_bytes,
      sha256: row.sha256,
      created_at: row.created_at,
    };
  }

  private hydrateOutboxRows(rows: OutboxRow[]): OutboxRecord[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const attRows = this.db
      .prepare(
        `SELECT * FROM outbox_attachments WHERE outbox_id IN (${placeholders}) ORDER BY created_at ASC`
      )
      .all(...ids) as unknown as OutboxAttachmentRecord[];

    const byOutbox = new Map<string, OutboxAttachment[]>();
    for (const att of attRows) {
      const list = byOutbox.get(att.outbox_id);
      const pub = this.toPublicAttachment(att);
      if (list) {
        list.push(pub);
      } else {
        byOutbox.set(att.outbox_id, [pub]);
      }
    }

    return rows.map((row) => ({
      ...row,
      attachments: byOutbox.get(row.id) ?? [],
    }));
  }

  private nextMonotonicTimestamp(previousIso: string): string {
    const nowMs = Date.now();
    const prevMs = Date.parse(previousIso);
    const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
    return new Date(nextMs).toISOString();
  }

  public listOutboxAttachments(outboxId: string): OutboxAttachment[] {
    return this.getOutboxAttachmentsInternal(outboxId).map((r) =>
      this.toPublicAttachment(r)
    );
  }

  public getOutboxAttachmentsInternal(outboxId: string): OutboxAttachmentRecord[] {
    return this.db
      .prepare(
        'SELECT * FROM outbox_attachments WHERE outbox_id = ? ORDER BY created_at ASC'
      )
      .all(outboxId) as unknown as OutboxAttachmentRecord[];
  }

  public getOutboxAttachmentInternal(
    outboxId: string,
    attachmentId: string
  ): OutboxAttachmentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM outbox_attachments WHERE outbox_id = ? AND id = ?')
      .get(outboxId, attachmentId) as unknown as OutboxAttachmentRecord | undefined;
    return row ?? null;
  }

  public addOutboxAttachments(
    outboxId: string,
    prepared: PreparedAttachment[],
    opts?: { touchUpdatedAt?: boolean }
  ): OutboxAttachment[] {
    const existingItem = this.db
      .prepare('SELECT id, updated_at FROM outbox WHERE id = ?')
      .get(outboxId) as unknown as { id: string; updated_at: string } | undefined;
    if (!existingItem) {
      throw new AttachmentError(404, `Outbox item '${outboxId}' not found.`);
    }
    if (prepared.length === 0) return [];

    const existingAtts = this.getOutboxAttachmentsInternal(outboxId);
    const maxTotal = getMaxTotalAttachmentBytes();
    if (existingAtts.length + prepared.length > MAX_ATTACHMENTS_PER_EMAIL) {
      throw new AttachmentError(
        400,
        `Too many attachments: maximum is ${MAX_ATTACHMENTS_PER_EMAIL} per email.`
      );
    }
    const existingBytes = existingAtts.reduce((sum, a) => sum + a.size_bytes, 0);
    const incomingBytes = prepared.reduce((sum, a) => sum + a.size_bytes, 0);
    if (existingBytes + incomingBytes > maxTotal) {
      throw new AttachmentError(
        413,
        `Total attachment size exceeds maximum limit of ${maxTotal} bytes per email.`
      );
    }

    const writtenPaths: string[] = [];
    const created: OutboxAttachment[] = [];
    const insertStmt = this.db.prepare(
      `INSERT INTO outbox_attachments (
        id, outbox_id, filename, content_type, size_bytes, sha256, storage_path, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    try {
      this.db.exec('BEGIN IMMEDIATE');
      const now = new Date().toISOString();
      for (const att of prepared) {
        const attId = `att_${crypto.randomUUID().slice(0, 12)}`;
        const diskPath = writeAttachmentFile(
          this.attachmentsDir,
          outboxId,
          attId,
          att.filename,
          att.buffer
        );
        writtenPaths.push(diskPath);
        insertStmt.run(
          attId,
          outboxId,
          att.filename,
          att.content_type,
          att.size_bytes,
          att.sha256,
          diskPath,
          now
        );
        created.push({
          id: attId,
          outbox_id: outboxId,
          filename: att.filename,
          content_type: att.content_type,
          size_bytes: att.size_bytes,
          sha256: att.sha256,
          created_at: now,
        });
      }

      if (opts?.touchUpdatedAt !== false) {
        const bumped = this.nextMonotonicTimestamp(existingItem.updated_at);
        this.db
          .prepare('UPDATE outbox SET updated_at = ? WHERE id = ?')
          .run(bumped, outboxId);
      }
      this.db.exec('COMMIT');
      return created;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors
      }
      for (const p of writtenPaths) {
        removeAttachmentFile(p);
      }
      throw err;
    }
  }

  public deleteOutboxAttachment(
    outboxId: string,
    attachmentId: string
  ): OutboxAttachment | null {
    const existingItem = this.db
      .prepare('SELECT id, updated_at FROM outbox WHERE id = ?')
      .get(outboxId) as unknown as { id: string; updated_at: string } | undefined;
    if (!existingItem) return null;

    const existing = this.getOutboxAttachmentInternal(outboxId, attachmentId);
    if (!existing) return null;

    const res = this.db
      .prepare('DELETE FROM outbox_attachments WHERE outbox_id = ? AND id = ?')
      .run(outboxId, attachmentId);
    if (Number(res.changes) === 0) return null;

    removeAttachmentFile(existing.storage_path);
    const bumped = this.nextMonotonicTimestamp(existingItem.updated_at);
    this.db
      .prepare('UPDATE outbox SET updated_at = ? WHERE id = ?')
      .run(bumped, outboxId);

    return this.toPublicAttachment(existing);
  }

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
    attachments?: PreparedAttachment[];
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

    if (input.attachments && input.attachments.length > 0) {
      try {
        this.addOutboxAttachments(id, input.attachments, { touchUpdatedAt: false });
      } catch (err) {
        this.deleteOutboxItem(id);
        throw err;
      }
    }

    return this.getOutboxItem(id)!;
  }

  public getOutboxItem(id: string): OutboxRecord | null {
    const row = this.db
      .prepare('SELECT * FROM outbox WHERE id = ?')
      .get(id) as unknown as OutboxRow | undefined;
    if (!row) return null;
    return {
      ...row,
      attachments: this.listOutboxAttachments(row.id),
    };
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

    const rows = this.db
      .prepare(`SELECT * FROM outbox ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as OutboxRow[];
    return this.hydrateOutboxRows(rows);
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
    if (Number(res.changes) > 0) {
      removeOutboxAttachmentsDir(this.attachmentsDir, id);
      return true;
    }
    return false;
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
      .all(nowIso, nowIso) as unknown as OutboxRow[];

    const claimedRows: OutboxRow[] = [];
    for (const item of due) {
      const res = this.db
        .prepare(
          `UPDATE outbox SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'scheduled'`
        )
        .run(nowIso, item.id);
      if (Number(res.changes) === 1) {
        claimedRows.push({ ...item, status: 'sending', updated_at: nowIso });
      }
    }
    return this.hydrateOutboxRows(claimedRows);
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

  // ---------- One-Time Local Client Pairing ----------

  private static readonly PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  private generatePairingDisplayCode(): string {
    const bytes = crypto.randomBytes(6);
    let out = '';
    for (let i = 0; i < 6; i += 1) {
      out += OuranaMailDB.PAIRING_CODE_ALPHABET[bytes[i] & 31];
    }
    return out;
  }

  private toPublicPairing(row: PairingRequestRecord): PublicPairingRequest {
    return {
      pairing_id: row.id,
      client_name: row.client_name,
      requested_scopes: JSON.parse(row.requested_scopes) as TokenScope[],
      display_code: row.display_code,
      status: row.status,
      token_id: row.token_id,
      approved_by: row.approved_by,
      created_at: row.created_at,
      expires_at: row.expires_at,
      resolved_at: row.resolved_at,
    };
  }

  public expireStalePairings(nowIso = new Date().toISOString()): number {
    const expiredApproved = this.db
      .prepare(
        `SELECT id, client_name, token_id FROM pairing_requests
         WHERE status = 'approved' AND expires_at <= ? AND token_id IS NOT NULL`
      )
      .all(nowIso) as unknown as Array<{ id: string; client_name: string; token_id: string }>;

    const res = this.db
      .prepare(
        `UPDATE pairing_requests
         SET status = 'expired', encrypted_token = NULL, resolved_at = COALESCE(resolved_at, ?)
         WHERE status IN ('pending', 'approved') AND expires_at <= ?`
      )
      .run(nowIso, nowIso);

    for (const row of expiredApproved) {
      if (this.revokeApiToken(row.token_id)) {
        this.logAudit({
          actor: 'system:pairing_expiry',
          action: 'token.revoke',
          target_type: 'api_token',
          target_id: row.token_id,
          details: `Auto-revoked unretrieved token from expired pairing ${row.id} (${row.client_name})`,
        });
      }
    }

    return Number(res.changes);
  }

  public countActivePendingPairings(nowIso = new Date().toISOString()): number {
    this.expireStalePairings(nowIso);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM pairing_requests WHERE status = 'pending'`)
      .get() as unknown as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  public createPairingRequest(input: {
    client_name: string;
    requested_scopes: TokenScope[];
    client_secret_hash: string;
    ttlMs?: number;
    nowIso?: string;
  }): PublicPairingRequest {
    const allowedSet = new Set<string>(PAIRING_ALLOWED_SCOPES);
    if (
      !input.requested_scopes.length ||
      input.requested_scopes.some((s) => !allowedSet.has(s))
    ) {
      throw new Error('Requested scopes contain a disallowed scope for pairing.');
    }

    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMs = input.ttlMs ?? 5 * 60_000;
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const id = `pair_${crypto.randomUUID().slice(0, 12)}`;
    const displayCode = this.generatePairingDisplayCode();

    this.db
      .prepare(
        `INSERT INTO pairing_requests (
          id, client_name, requested_scopes, client_secret_hash, display_code,
          status, encrypted_token, token_id, approved_by, created_at, expires_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?, NULL)`
      )
      .run(
        id,
        input.client_name,
        JSON.stringify(input.requested_scopes),
        input.client_secret_hash.toLowerCase(),
        displayCode,
        createdAt,
        expiresAt
      );

    const row = this.getPairingRequestInternal(id)!;
    return this.toPublicPairing(row);
  }

  public getPairingRequestInternal(id: string): PairingRequestRecord | null {
    const row = this.db
      .prepare('SELECT * FROM pairing_requests WHERE id = ?')
      .get(id) as unknown as PairingRequestRecord | undefined;
    return row ?? null;
  }

  public listPendingPairings(nowIso = new Date().toISOString()): PublicPairingRequest[] {
    this.expireStalePairings(nowIso);
    const rows = this.db
      .prepare(
        `SELECT * FROM pairing_requests
         WHERE status = 'pending'
         ORDER BY created_at DESC`
      )
      .all() as unknown as PairingRequestRecord[];
    return rows.map((r) => this.toPublicPairing(r));
  }

  public approvePairingRequest(
    id: string,
    approvedBy: string,
    nowIso = new Date().toISOString()
  ):
    | { ok: true; pairing: PublicPairingRequest; token: PublicApiToken }
    | { ok: false; reason: 'not_found' | 'expired' | 'not_pending'; status?: PairingStatus } {
    this.expireStalePairings(nowIso);
    const existing = this.getPairingRequestInternal(id);
    if (!existing) {
      return { ok: false, reason: 'not_found' };
    }
    if (existing.status === 'expired') {
      return { ok: false, reason: 'expired', status: existing.status };
    }
    if (existing.status !== 'pending') {
      return { ok: false, reason: 'not_pending', status: existing.status };
    }

    const allowedSet = new Set<string>(PAIRING_ALLOWED_SCOPES);
    const scopes = (JSON.parse(existing.requested_scopes) as TokenScope[]).filter((s) =>
      allowedSet.has(s)
    );
    if (scopes.length === 0) {
      return { ok: false, reason: 'not_pending', status: existing.status };
    }

    const { record, plaintextToken } = this.createApiToken(existing.client_name, scopes);
    const encryptedToken = encryptSecret(plaintextToken);

    const res = this.db
      .prepare(
        `UPDATE pairing_requests
         SET status = 'approved', encrypted_token = ?, token_id = ?, approved_by = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(encryptedToken, record.id, approvedBy, nowIso, id);

    if (Number(res.changes) !== 1) {
      this.revokeApiToken(record.id);
      const latest = this.getPairingRequestInternal(id);
      return {
        ok: false,
        reason: latest?.status === 'expired' ? 'expired' : 'not_pending',
        status: latest?.status,
      };
    }

    const updated = this.getPairingRequestInternal(id)!;
    return {
      ok: true,
      pairing: this.toPublicPairing(updated),
      token: record,
    };
  }

  public denyPairingRequest(
    id: string,
    nowIso = new Date().toISOString()
  ):
    | { ok: true; pairing: PublicPairingRequest }
    | { ok: false; reason: 'not_found' | 'expired' | 'not_pending'; status?: PairingStatus } {
    this.expireStalePairings(nowIso);
    const existing = this.getPairingRequestInternal(id);
    if (!existing) {
      return { ok: false, reason: 'not_found' };
    }
    if (existing.status === 'expired') {
      return { ok: false, reason: 'expired', status: existing.status };
    }
    if (existing.status !== 'pending') {
      return { ok: false, reason: 'not_pending', status: existing.status };
    }

    const res = this.db
      .prepare(
        `UPDATE pairing_requests
         SET status = 'denied', encrypted_token = NULL, resolved_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(nowIso, id);

    if (Number(res.changes) !== 1) {
      const latest = this.getPairingRequestInternal(id);
      return {
        ok: false,
        reason: latest?.status === 'expired' ? 'expired' : 'not_pending',
        status: latest?.status,
      };
    }

    const updated = this.getPairingRequestInternal(id)!;
    return { ok: true, pairing: this.toPublicPairing(updated) };
  }

  public consumeApprovedPairingToken(
    id: string,
    nowIso = new Date().toISOString()
  ): {
    token: string;
    token_id: string | null;
    client_name: string;
    scopes: TokenScope[];
  } | null {
    this.expireStalePairings(nowIso);
    const existing = this.getPairingRequestInternal(id);
    if (!existing || existing.status !== 'approved' || !existing.encrypted_token) {
      return null;
    }

    const res = this.db
      .prepare(
        `UPDATE pairing_requests
         SET status = 'consumed', encrypted_token = NULL, resolved_at = ?
         WHERE id = ? AND status = 'approved'`
      )
      .run(nowIso, id);

    if (Number(res.changes) !== 1) {
      return null;
    }

    const token = decryptSecret(existing.encrypted_token);
    return {
      token,
      token_id: existing.token_id,
      client_name: existing.client_name,
      scopes: JSON.parse(existing.requested_scopes) as TokenScope[],
    };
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
