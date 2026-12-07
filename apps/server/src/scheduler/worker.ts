import { OuranaMailDB } from '../db/database.js';
import { MailEngine } from '../mail/engine.js';

const RETRY_BACKOFF_MS = [
  60_000,       // Attempt 1 -> 1 minute
  5 * 60_000,   // Attempt 2 -> 5 minutes
  15 * 60_000,  // Attempt 3 -> 15 minutes
] as const;

const PRE_TRANSMISSION_COMMANDS = new Set([
  'CONN',
  'EHLO',
  'HELO',
  'STARTTLS',
  'AUTH PLAIN',
  'AUTH LOGIN',
]);

const SOCKET_UNCERTAIN_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ESOCKET',
  'EPIPE',
]);

export const DELIVERY_STATUS_UNKNOWN_MESSAGE =
  'Delivery status unknown; check Sent folder before re-sending';

/**
 * Only retry errors that are provably transient BEFORE message transmission:
 * (a) explicit SMTP 4xx responseCode, OR
 * (b) nodemailer failure on a pre-DATA command (CONN, EHLO, HELO, STARTTLS, AUTH PLAIN/LOGIN)
 *     when no 5xx responseCode was returned.
 * Never inspects free-text err.message.
 */
export function isTransientSmtpError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { responseCode?: unknown; command?: unknown };

  if (typeof e.responseCode === 'number') {
    return e.responseCode >= 400 && e.responseCode < 500;
  }

  if (typeof e.command === 'string') {
    return PRE_TRANSMISSION_COMMANDS.has(e.command.trim().toUpperCase());
  }

  return false;
}

/**
 * Detects errors occurring during or after DATA (or socket dropouts with unknown command),
 * where the remote SMTP server may already have accepted the message.
 */
export function isDeliveryStatusUnknownError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; command?: unknown; responseCode?: unknown };

  // A definitive SMTP 5xx response means the server explicitly rejected the message
  if (typeof e.responseCode === 'number') {
    return false;
  }

  const cmd = typeof e.command === 'string' ? e.command.trim().toUpperCase() : '';
  const code = typeof e.code === 'string' ? e.code.trim().toUpperCase() : '';

  if (cmd === 'DATA' || cmd === 'BDAT' || cmd === 'QUIT') {
    return true;
  }
  if (!cmd && SOCKET_UNCERTAIN_CODES.has(code)) {
    return true;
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
          const rawMessage = err instanceof Error ? err.message : String(err);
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
              error_message: `Transient SMTP error (retry ${nextAttemptCount}/${RETRY_BACKOFF_MS.length} at ${nextAttemptAt}): ${rawMessage}`,
            });
            this.db.logAudit({
              actor: 'scheduler',
              action: 'email.retry_scheduled',
              target_type: 'outbox',
              target_id: item.id,
              details: `Retry ${nextAttemptCount}/${RETRY_BACKOFF_MS.length} at ${nextAttemptAt}: ${rawMessage}`,
            });
            retried += 1;
          } else {
            const finalMessage = isDeliveryStatusUnknownError(err)
              ? `${DELIVERY_STATUS_UNKNOWN_MESSAGE} (SMTP: ${rawMessage})`
              : rawMessage;
            this.db.updateOutboxItem(item.id, {
              status: 'failed',
              attempt_count: currentAttempts + 1,
              next_attempt_at: null,
              error_message: finalMessage,
            });
            this.db.logAudit({
              actor: 'scheduler',
              action: 'email.send_failed',
              target_type: 'outbox',
              target_id: item.id,
              details: finalMessage,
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
