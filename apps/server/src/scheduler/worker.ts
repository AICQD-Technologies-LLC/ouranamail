import { OuranaMailDB } from '../db/database.js';
import { MailEngine } from '../mail/engine.js';

const RETRY_BACKOFF_MS = [
  60_000,       // Attempt 1 -> 1 minute
  5 * 60_000,   // Attempt 2 -> 5 minutes
  15 * 60_000,  // Attempt 3 -> 15 minutes
] as const;

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNECTION',
  'ETIMEDOUT',
  'ECONNRESET',
  'ESOCKET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export function isTransientSmtpError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    responseCode?: unknown;
    message?: unknown;
  };
  if (typeof e.code === 'string' && TRANSIENT_ERROR_CODES.has(e.code.toUpperCase())) {
    return true;
  }
  if (typeof e.responseCode === 'number' && e.responseCode >= 400 && e.responseCode < 500) {
    return true;
  }
  if (typeof e.message === 'string') {
    const msg = e.message;
    if (
      /\b4\d{2}\b/.test(msg) ||
      /ETIMEDOUT|ECONNRESET|ECONNECTION|ESOCKET|EAI_AGAIN|temporarily unavailable|try again later|rate limit/i.test(
        msg
      )
    ) {
      return true;
    }
  }
  return false;
}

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
    // Recover stuck items and dispatch due emails immediately on startup
    void this.tick();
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
    recovered: number;
    processed: number;
    sent: number;
    retried: number;
    failed: number;
  }> {
    if (this.running) {
      return { recovered: 0, processed: 0, sent: 0, retried: 0, failed: 0 };
    }
    this.running = true;
    let recovered = 0;
    let sent = 0;
    let retried = 0;
    let failed = 0;
    let processed = 0;

    try {
      recovered = this.db.recoverStuckSendingEmails(nowIso);
      const dueItems = this.db.claimDueScheduledEmails(nowIso);

      for (const item of dueItems) {
        processed += 1;
        const account = this.db.getAccountInternal(item.account_id);
        if (!account) {
          this.db.updateOutboxItem(item.id, {
            status: 'failed',
            next_attempt_at: null,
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
            next_attempt_at: null,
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
          const currentAttempts = item.attempt_count ?? 0;

          if (isTransientSmtpError(err) && currentAttempts < RETRY_BACKOFF_MS.length) {
            const backoffMs = RETRY_BACKOFF_MS[currentAttempts];
            const nextAttemptCount = currentAttempts + 1;
            const nextAttemptAt = new Date(
              Date.parse(nowIso) + backoffMs
            ).toISOString();

            this.db.updateOutboxItem(item.id, {
              status: 'scheduled',
              attempt_count: nextAttemptCount,
              next_attempt_at: nextAttemptAt,
              error_message: `Transient SMTP error (retry ${nextAttemptCount}/${RETRY_BACKOFF_MS.length} at ${nextAttemptAt}): ${message}`,
            });
            this.db.logAudit({
              actor: 'scheduler',
              action: 'email.retry_scheduled',
              target_type: 'outbox',
              target_id: item.id,
              details: `Retry ${nextAttemptCount}/${RETRY_BACKOFF_MS.length} at ${nextAttemptAt}: ${message}`,
            });
            retried += 1;
          } else {
            this.db.updateOutboxItem(item.id, {
              status: 'failed',
              attempt_count: currentAttempts + 1,
              next_attempt_at: null,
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
      }
    } finally {
      this.running = false;
    }

    return { recovered, processed, sent, retried, failed };
  }
}
