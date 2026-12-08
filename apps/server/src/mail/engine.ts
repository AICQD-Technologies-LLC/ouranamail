import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { decryptSecret } from '../crypto/secrets.js';
import { OuranaMailDB } from '../db/database.js';
import { AccountRecord, OutboxRecord } from '../types.js';

export interface MailTransportResult {
  messageId: string;
}

export interface MailEngine {
  testConnection(account: AccountRecord): Promise<{ imap: string; smtp: string }>;
  syncInbox(account: AccountRecord, maxMessages?: number): Promise<{ synced: number }>;
  sendOutboxItem(account: AccountRecord, item: OutboxRecord): Promise<MailTransportResult>;
}

export class ImapSmtpMailEngine implements MailEngine {
  constructor(private readonly db: OuranaMailDB) {}

  private isMockAccount(account: AccountRecord): boolean {
    return (
      account.imap_host.startsWith('mock://') ||
      account.smtp_host.startsWith('mock://')
    );
  }

  private createImapClient(account: AccountRecord, password: string): ImapFlow {
    const client = new ImapFlow({
      host: account.imap_host,
      port: account.imap_port,
      secure: Boolean(account.imap_secure),
      auth: { user: account.username, pass: password },
      logger: false,
    });
    // Prevent dropped sockets from crashing the Node process with unhandled 'error' events
    client.on('error', (err) => {
      console.error(
        `[OuranaMail IMAP error] (${account.email}):`,
        err instanceof Error ? err.message : String(err)
      );
    });
    return client;
  }

  public async testConnection(
    account: AccountRecord
  ): Promise<{ imap: string; smtp: string }> {
    if (this.isMockAccount(account)) {
      return {
        imap: 'ok (mock sandbox)',
        smtp: 'ok (mock sandbox)',
      };
    }

    const password = decryptSecret(account.encrypted_password);

    const imap = this.createImapClient(account, password);
    try {
      await imap.connect();
    } finally {
      await imap.logout().catch(() => {});
    }

    const transport = nodemailer.createTransport({
      host: account.smtp_host,
      port: account.smtp_port,
      secure: Boolean(account.smtp_secure),
      auth: { user: account.username, pass: password },
    });
    try {
      await transport.verify();
    } finally {
      transport.close();
    }

    return { imap: 'connected', smtp: 'verified' };
  }

  public async syncInbox(
    account: AccountRecord,
    maxMessages = 40
  ): Promise<{ synced: number }> {
    if (this.isMockAccount(account)) {
      this.db.markAccountSynced(account.id);
      return { synced: 0 };
    }

    const password = decryptSecret(account.encrypted_password);
    const client = this.createImapClient(account, password);

    let synced = 0;
    let lock: Awaited<ReturnType<ImapFlow['getMailboxLock']>> | null = null;
    try {
      await client.connect();
      lock = await client.getMailboxLock('INBOX');
      const mailbox = client.mailbox;
      const total = mailbox ? mailbox.exists : 0;
      if (total > 0) {
        const startSeq = Math.max(1, total - maxMessages + 1);
        const range = `${startSeq}:${total}`;

        for await (const msg of client.fetch(range, {
          uid: true,
          flags: true,
          source: true,
          internalDate: true,
        })) {
          if (!msg.source) continue;
          const parsed = await simpleParser(msg.source);
          const fromText = parsed.from?.text ?? '(unknown sender)';
          const toText = Array.isArray(parsed.to)
            ? parsed.to.map((t) => t.text).join(', ')
            : parsed.to?.text ?? account.email;
          const ccText = Array.isArray(parsed.cc)
            ? parsed.cc.map((c) => c.text).join(', ')
            : parsed.cc?.text ?? '';

          const receivedAt = (
            parsed.date ??
            (msg.internalDate instanceof Date ? msg.internalDate : new Date())
          ).toISOString();

          this.db.upsertMessage({
            account_id: account.id,
            folder: 'INBOX',
            uid: msg.uid,
            message_id: parsed.messageId ?? null,
            from_addr: fromText,
            to_addr: toText,
            cc_addr: ccText,
            subject: parsed.subject ?? '(no subject)',
            text_body: parsed.text ?? '',
            html_body: typeof parsed.html === 'string' ? parsed.html : '',
            is_read: msg.flags?.has('\\Seen') ?? false,
            received_at: receivedAt,
          });
          synced += 1;
        }
      }
    } finally {
      try {
        lock?.release();
      } catch {
        // ignore lock release errors on disconnected sockets
      }
      await client.logout().catch(() => {});
    }

    this.db.markAccountSynced(account.id);
    return { synced };
  }

  public async sendOutboxItem(
    account: AccountRecord,
    item: OutboxRecord
  ): Promise<MailTransportResult> {
    const storedAttachments = this.db.getOutboxAttachmentsInternal(item.id);
    for (const att of storedAttachments) {
      if (!fs.existsSync(att.storage_path)) {
        throw new Error(
          `Attachment '${att.filename}' (${att.id}) is missing from storage; email was not sent.`
        );
      }
    }

    if (this.isMockAccount(account)) {
      return {
        messageId: `<mock-${crypto.randomUUID().slice(0, 12)}@ouranamail.local>`,
      };
    }

    const password = decryptSecret(account.encrypted_password);
    const transport = nodemailer.createTransport({
      host: account.smtp_host,
      port: account.smtp_port,
      secure: Boolean(account.smtp_secure),
      auth: { user: account.username, pass: password },
    });

    const fromHeader = account.display_name
      ? `"${account.display_name.replace(/"/g, '')}" <${account.email}>`
      : account.email;

    try {
      const info = await transport.sendMail({
        from: fromHeader,
        to: item.to_addr,
        cc: item.cc_addr || undefined,
        bcc: item.bcc_addr || undefined,
        subject: item.subject,
        text: item.body_text,
        html: item.body_html || undefined,
        attachments:
          storedAttachments.length > 0
            ? storedAttachments.map((att) => ({
                filename: att.filename,
                path: att.storage_path,
                contentType: att.content_type,
              }))
            : undefined,
      });

      return { messageId: info.messageId };
    } finally {
      transport.close();
    }
  }
}
