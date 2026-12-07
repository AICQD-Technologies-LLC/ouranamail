import { OuranaMailDB } from '../db/database.js';
import { MailEngine } from '../mail/engine.js';

export class ScheduleSendWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: OuranaMailDB,
    private readonly mailEngine: MailEngine,
    private readonly intervalMs = 15_000
  ) {}

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async tick(nowIso = new Date().toISOString()): Promise<{
    processed: number;
    sent: number;
    failed: number;
  }> {
    if (this.running) {
      return { processed: 0, sent: 0, failed: 0 };
    }
    this.running = true;
    let sent = 0;
    let failed = 0;
    let processed = 0;

    try {
      const dueItems = this.db.claimDueScheduledEmails(nowIso);
      for (const item of dueItems) {
        processed += 1;
        const account = this.db.getAccountInternal(item.account_id);
        if (!account) {
          this.db.updateOutboxItem(item.id, {
            status: 'failed',
            error_message: 'Associated email account no longer exists.',
          });
          failed += 1;
          continue;
        }

        try {
          const result = await this.mailEngine.sendOutboxItem(account, item);
          const sentAt = new Date().toISOString();
          this.db.updateOutboxItem(item.id, {
            status: 'sent',
            sent_at: sentAt,
            smtp_message_id: result.messageId,
            error_message: null,
          });
          this.db.logAudit({
            actor: 'scheduler',
            action: 'email.sent',
            target_type: 'outbox',
            target_id: item.id,
            details: `Sent to ${item.to_addr} (${result.messageId})`,
          });
          sent += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.db.updateOutboxItem(item.id, {
            status: 'failed',
            error_message: message,
          });
          this.db.logAudit({
            actor: 'scheduler',
            action: 'email.send_failed',
            target_type: 'outbox',
            target_id: item.id,
            details: message,
          });
          failed += 1;
        }
      }
    } finally {
      this.running = false;
    }

    return { processed, sent, failed };
  }
}
