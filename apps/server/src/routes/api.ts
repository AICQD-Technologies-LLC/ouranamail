import crypto from 'node:crypto';
import fs from 'node:fs';
import { Request, Response, NextFunction, RequestHandler, Router } from 'express';
import { z } from 'zod';
import {
  createAuthMiddleware,
  isLoopbackAddress,
  requireAdmin,
  requireScope,
} from '../auth/middleware.js';
import {
  AttachmentError,
  AttachmentInputSchema,
  buildContentDisposition,
  MAX_ATTACHMENTS_PER_EMAIL,
  prepareAttachments,
  PreparedAttachment,
  SAFE_INLINE_PREVIEW_MIMES,
} from '../attachments/store.js';
import { OuranaMailDB } from '../db/database.js';
import { MailEngine } from '../mail/engine.js';
import { ScheduleSendWorker } from '../scheduler/worker.js';
import { ALL_SCOPES, OutboxStatus, PAIRING_ALLOWED_SCOPES, TokenScope } from '../types.js';
import {
  buildOutboxReviewUrl,
  getRepoRoot,
  getServerVersion,
  resolvePublicBaseUrl,
  serverAllowsLocalPathAttachments,
} from '../config/env.js';
import {
  AutostartStatus,
  getAutostartStatusForRepo,
  setAutostartEnabledForRepo,
} from '../system/autostart.js';
import {
  DEFAULT_TIMEZONE,
  isTooFarInPast,
  isValidIanaTimeZone,
  parseStrictScheduledFor,
} from '../util/time.js';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const RawOptionalScheduledForSchema = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? null : val),
  z.string().nullable().optional()
);

const IanaTimeZoneSchema = z
  .string()
  .refine((tz) => isValidIanaTimeZone(tz), {
    message: 'Invalid IANA timezone identifier',
  });

const CreateAccountSchema = z.object({
  label: z.string().min(1).max(80),
  display_name: z.string().max(120).default(''),
  email: z.string().email(),
  imap_host: z.string().min(1),
  imap_port: z.coerce.number().int().min(1).max(65535).default(993),
  imap_secure: z.boolean().default(true),
  smtp_host: z.string().min(1),
  smtp_port: z.coerce.number().int().min(1).max(65535).default(465),
  smtp_secure: z.boolean().default(true),
  username: z.string().min(1),
  password: z.string().min(1),
});

function isDirectLocalHttpRequest(
  req: Request,
  serverOpts?: { nodeEnv?: string; host?: string }
): boolean {
  if (!serverAllowsLocalPathAttachments(serverOpts)) return false;
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  if (
    req.headers['x-forwarded-for'] ||
    req.headers.forwarded ||
    req.headers['x-real-ip'] ||
    req.headers['x-forwarded-host']
  ) {
    return false;
  }
  return true;
}

const PairingRequestBodySchema = z.object({
  client_name: z.string().trim().min(1).max(80),
  requested_scopes: z.array(z.string().trim().min(1)).min(1).max(10),
  client_secret_hash: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, 'client_secret_hash must be a 64-character SHA-256 hex digest'),
});

export interface PairingOptions {
  ttlMs?: number;
  maxPending?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  pollRateLimitMax?: number;
  pollRateLimitWindowMs?: number;
}

const CreateOutboxSchema = z.object({
  account_id: z.string().min(1),
  to_addr: z.string().min(3),
  cc_addr: z.string().optional().default(''),
  bcc_addr: z.string().optional().default(''),
  subject: z.string().min(1),
  body_text: z.string().min(1),
  body_html: z.string().optional().default(''),
  mode: z.enum(['draft', 'propose', 'schedule', 'send_now']).default('draft'),
  scheduled_for: RawOptionalScheduledForSchema,
  timezone: IanaTimeZoneSchema.optional().default(DEFAULT_TIMEZONE),
  attachments: z.array(AttachmentInputSchema).max(MAX_ATTACHMENTS_PER_EMAIL).optional().default([]),
});

const AddAttachmentsPayloadSchema = z.union([
  z.object({
    attachments: z.array(AttachmentInputSchema).min(1).max(MAX_ATTACHMENTS_PER_EMAIL),
  }),
  AttachmentInputSchema,
]);

const UpdateOutboxSchema = z.object({
  to_addr: z.string().min(3).optional(),
  cc_addr: z.string().optional(),
  bcc_addr: z.string().optional(),
  subject: z.string().min(1).optional(),
  body_text: z.string().min(1).optional(),
  body_html: z.string().optional(),
  scheduled_for: RawOptionalScheduledForSchema,
  timezone: IanaTimeZoneSchema.optional(),
});

const ApproveOutboxSchema = z.object({
  send_now: z.boolean().optional().default(false),
  confirm_send_now: z.boolean().optional().default(false),
  scheduled_for: RawOptionalScheduledForSchema,
  timezone: IanaTimeZoneSchema.optional(),
  expected_updated_at: z.string().optional(),
});

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(80),
  scopes: z
    .array(z.enum(['mail.read', 'mail.draft', 'mail.schedule', 'mail.send']))
    .min(1),
});

const SetAutostartSchema = z.object({
  enabled: z.boolean(),
});

export interface SystemControls {
  instanceNonce: string;
  startedAt: string;
  supervised: boolean;
  supervisorPid?: number | null;
  getSupervisorPid?: () => number | null;
  repoRoot: string;
  onShutdown?: () => void;
  getAutostartStatus?: () => Promise<AutostartStatus> | AutostartStatus;
  setAutostartEnabled?: (enabled: boolean) => Promise<AutostartStatus> | AutostartStatus;
}

export function createApiRouter(deps: {
  db: OuranaMailDB;
  mailEngine: MailEngine;
  scheduler: ScheduleSendWorker;
  adminToken?: string;
  nodeEnv?: string;
  host?: string;
  publicUrl?: string;
  system?: Partial<SystemControls>;
  pairing?: PairingOptions;
}): Router {
  const { db, mailEngine, scheduler, adminToken, nodeEnv, host } = deps;
  const publicBaseUrl = resolvePublicBaseUrl(deps.publicUrl);
  const instanceNonce =
    deps.system?.instanceNonce ||
    (process.env.OURANAMAIL_INSTANCE_NONCE || '').trim() ||
    crypto.randomBytes(16).toString('hex');
  const startedAt = deps.system?.startedAt || new Date().toISOString();
  const supervised =
    deps.system?.supervised ?? process.env.OURANAMAIL_SUPERVISED === '1';
  const resolveSupervisorPid = (): number | null => {
    if (deps.system?.getSupervisorPid) {
      return deps.system.getSupervisorPid();
    }
    if (deps.system?.supervisorPid !== undefined) {
      return deps.system.supervisorPid;
    }
    if (!supervised) return null;
    return process.connected ? process.ppid : null;
  };
  const repoRoot = deps.system?.repoRoot || getRepoRoot();
  const router = Router();

  // Public health & capability metadata
  const serverVersion = getServerVersion();
  const authMiddleware = createAuthMiddleware(db, { adminToken, nodeEnv });

  const pairingTtlMs = deps.pairing?.ttlMs ?? 5 * 60_000;
  const pairingMaxPending = deps.pairing?.maxPending ?? 3;
  const pairingRateLimitMax = deps.pairing?.rateLimitMax ?? 10;
  const pairingRateLimitWindowMs = deps.pairing?.rateLimitWindowMs ?? 60_000;
  const pairingPollRateLimitMax = deps.pairing?.pollRateLimitMax ?? 60;
  const pairingPollRateLimitWindowMs = deps.pairing?.pollRateLimitWindowMs ?? 60_000;
  const pairingRequestTimestamps: number[] = [];
  const pairingPollTimestamps: number[] = [];

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      name: 'OuranaMail',
      version: serverVersion,
      public_url: process.env.OURANAMAIL_PUBLIC_URL || 'http://localhost:4545',
      admin_auth_required: Boolean(
        (adminToken ?? process.env.OURANAMAIL_ADMIN_TOKEN ?? '').trim()
      ),
      supported_scopes: ALL_SCOPES,
    });
  });

  // ---------- Local Client Pairing (Direct Loopback Only) ----------

  router.post('/pairing/request', (req, res) => {
    if (!isDirectLocalHttpRequest(req, { nodeEnv, host })) {
      res.status(403).json({
        error: 'Pairing requests are only accepted via direct loopback connections on local development servers.',
      });
      return;
    }

    const nowMs = Date.now();
    while (
      pairingRequestTimestamps.length > 0 &&
      nowMs - pairingRequestTimestamps[0] >= pairingRateLimitWindowMs
    ) {
      pairingRequestTimestamps.shift();
    }
    if (pairingRequestTimestamps.length >= pairingRateLimitMax) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((pairingRateLimitWindowMs - (nowMs - pairingRequestTimestamps[0])) / 1000)
      );
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'Too many pairing requests. Please wait and try again.',
      });
      return;
    }
    pairingRequestTimestamps.push(nowMs);

    const parsed = PairingRequestBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid pairing request payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const allowedScopes = new Set<string>(PAIRING_ALLOWED_SCOPES);
    const disallowed = parsed.data.requested_scopes.filter((s) => !allowedScopes.has(s));
    if (disallowed.length > 0) {
      db.logAudit({
        actor: `pairing:${parsed.data.client_name}`,
        action: 'pairing.request_rejected',
        target_type: 'pairing',
        details: `Rejected disallowed scope(s): ${disallowed.join(', ')}`,
      });
      res.status(403).json({
        error: `Disallowed pairing scope(s): ${disallowed.join(', ')}. Only mail.read, mail.draft, and mail.schedule are permitted.`,
      });
      return;
    }

    const uniqueScopes = Array.from(new Set(parsed.data.requested_scopes)) as TokenScope[];

    if (db.countActivePendingPairings() >= pairingMaxPending) {
      res.status(429).json({
        error: `Too many pending pairing requests (maximum ${pairingMaxPending}). Approve, deny, or wait for an existing request to expire.`,
      });
      return;
    }

    const pairing = db.createPairingRequest({
      client_name: parsed.data.client_name,
      requested_scopes: uniqueScopes,
      client_secret_hash: parsed.data.client_secret_hash,
      ttlMs: pairingTtlMs,
    });

    db.logAudit({
      actor: `pairing:${parsed.data.client_name}`,
      action: 'pairing.request',
      target_type: 'pairing',
      target_id: pairing.pairing_id,
      details: `Code ${pairing.display_code}, scopes: ${pairing.requested_scopes.join(', ')}`,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      pairing_id: pairing.pairing_id,
      display_code: pairing.display_code,
      expires_at: pairing.expires_at,
    });
  });

  // Registered before GET /pairing/:id so '/pairing/pending' never collides with ':id'
  router.get('/pairing/pending', authMiddleware, requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ pairings: db.listPendingPairings() });
  });

  router.get('/pairing/:id', (req, res) => {
    if (!isDirectLocalHttpRequest(req, { nodeEnv, host })) {
      res.status(403).json({
        error: 'Pairing retrieval is only accepted via direct loopback connections on local development servers.',
      });
      return;
    }

    const nowMs = Date.now();
    while (
      pairingPollTimestamps.length > 0 &&
      nowMs - pairingPollTimestamps[0] >= pairingPollRateLimitWindowMs
    ) {
      pairingPollTimestamps.shift();
    }
    if (pairingPollTimestamps.length >= pairingPollRateLimitMax) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((pairingPollRateLimitWindowMs - (nowMs - pairingPollTimestamps[0])) / 1000)
      );
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'Too many pairing status requests. Please wait and try again.',
      });
      return;
    }
    pairingPollTimestamps.push(nowMs);

    const id = String(req.params.id);
    const pairing = db.getPairingRequestInternal(id);
    if (!pairing) {
      res.status(404).json({ error: 'Pairing request not found' });
      return;
    }

    const rawSecret =
      typeof req.query.secret === 'string'
        ? req.query.secret
        : typeof req.headers['x-pairing-secret'] === 'string'
          ? req.headers['x-pairing-secret']
          : '';
    if (!rawSecret) {
      res.status(401).json({ error: 'Missing pairing secret' });
      return;
    }

    const providedDigest = crypto.createHash('sha256').update(rawSecret, 'utf8').digest();
    const expectedDigest = Buffer.from(pairing.client_secret_hash, 'hex');
    if (
      expectedDigest.length !== providedDigest.length ||
      !crypto.timingSafeEqual(providedDigest, expectedDigest)
    ) {
      db.logAudit({
        actor: `pairing:${pairing.client_name}`,
        action: 'pairing.secret_invalid',
        target_type: 'pairing',
        target_id: pairing.id,
        details: 'Rejected pairing retrieval with invalid client secret',
      });
      res.status(401).json({ error: 'Invalid pairing secret' });
      return;
    }

    db.expireStalePairings();
    const current = db.getPairingRequestInternal(id);
    if (!current) {
      res.status(404).json({ error: 'Pairing request not found' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');

    if (
      current.status === 'expired' ||
      current.status === 'denied' ||
      current.status === 'consumed'
    ) {
      res.status(410).json({
        error: `Pairing request is ${current.status}.`,
        status: current.status,
      });
      return;
    }

    if (current.status === 'pending') {
      res.json({
        status: 'pending',
        pairing_id: current.id,
        expires_at: current.expires_at,
      });
      return;
    }

    // status === 'approved': consume atomically and return newly minted token exactly once
    const consumed = db.consumeApprovedPairingToken(current.id);
    if (!consumed) {
      res.status(410).json({
        error: 'Pairing token has already been retrieved or expired.',
        status: 'consumed',
      });
      return;
    }

    db.logAudit({
      actor: `pairing:${consumed.client_name}`,
      action: 'pairing.token_issued',
      target_type: 'api_token',
      target_id: consumed.token_id,
      details: `Delivered paired token for ${consumed.client_name} (${consumed.scopes.join(', ')}) via ${current.id}`,
    });

    res.json({
      status: 'approved',
      pairing_id: current.id,
      token: consumed.token,
      token_id: consumed.token_id,
      client_name: consumed.client_name,
      scopes: consumed.scopes,
    });
  });

  // Protect all remaining /api routes
  router.use(authMiddleware);

  router.post('/pairing/:id/approve', requireAdmin, (req, res) => {
    const id = String(req.params.id);
    const result = db.approvePairingRequest(id, req.ouranaAuth!.actor);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        res.status(404).json({ error: 'Pairing request not found' });
        return;
      }
      if (result.reason === 'expired') {
        res.status(410).json({ error: 'Pairing request has expired', status: 'expired' });
        return;
      }
      res.status(409).json({
        error: `Pairing request cannot be approved (current status: '${result.status}')`,
        status: result.status,
      });
      return;
    }

    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'pairing.approve',
      target_type: 'pairing',
      target_id: result.pairing.pairing_id,
      details: `Approved ${result.pairing.client_name} (code ${result.pairing.display_code}, scopes: ${result.pairing.requested_scopes.join(', ')}, token: ${result.token.id})`,
    });
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'token.create',
      target_type: 'api_token',
      target_id: result.token.id,
      details: `Paired client ${result.pairing.client_name}; Scopes: ${result.token.scopes.join(', ')}`,
    });

    res.json({
      ok: true,
      pairing: result.pairing,
      token: result.token,
    });
  });

  router.post('/pairing/:id/deny', requireAdmin, (req, res) => {
    const id = String(req.params.id);
    const result = db.denyPairingRequest(id);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        res.status(404).json({ error: 'Pairing request not found' });
        return;
      }
      if (result.reason === 'expired') {
        res.status(410).json({ error: 'Pairing request has expired', status: 'expired' });
        return;
      }
      res.status(409).json({
        error: `Pairing request cannot be denied (current status: '${result.status}')`,
        status: result.status,
      });
      return;
    }

    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'pairing.deny',
      target_type: 'pairing',
      target_id: result.pairing.pairing_id,
      details: `Denied ${result.pairing.client_name} (code ${result.pairing.display_code})`,
    });

    res.json({
      ok: true,
      pairing: result.pairing,
    });
  });

  // ---------- Accounts ----------

  router.get('/accounts', requireScope('mail.read'), (_req, res) => {
    res.json({ accounts: db.listAccounts() });
  });

  router.post('/accounts', requireAdmin, (req, res) => {
    const parsed = CreateAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid account payload', details: parsed.error.flatten() });
      return;
    }
    const account = db.createAccount(parsed.data);
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'account.create',
      target_type: 'account',
      target_id: account.id,
      details: `Added ${account.email} (${account.imap_host} / ${account.smtp_host})`,
    });
    res.status(201).json({ account });
  });

  router.post(
    '/accounts/:id/test',
    requireAdmin,
    asyncHandler(async (req, res) => {
      const account = db.getAccountInternal(String(req.params.id));
      if (!account) {
        res.status(404).json({ error: 'Account not found' });
        return;
      }
      try {
        const result = await mailEngine.testConnection(account);
        res.json({ ok: true, ...result });
      } catch (err) {
        res.status(502).json({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })
  );

  router.post(
    '/accounts/:id/sync',
    requireScope('mail.read'),
    asyncHandler(async (req, res) => {
      const account = db.getAccountInternal(String(req.params.id));
      if (!account) {
        res.status(404).json({ error: 'Account not found' });
        return;
      }
      try {
        const result = await mailEngine.syncInbox(account, 40);
        db.logAudit({
          actor: req.ouranaAuth!.actor,
          action: 'account.sync',
          target_type: 'account',
          target_id: account.id,
          details: `Synced ${result.synced} message(s)`,
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        res.status(502).json({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })
  );

  router.delete('/accounts/:id', requireAdmin, (req, res) => {
    const deleted = db.deleteAccount(String(req.params.id));
    if (!deleted) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'account.delete',
      target_type: 'account',
      target_id: String(req.params.id),
    });
    res.json({ ok: true });
  });

  // ---------- Messages ----------

  router.get('/messages', requireScope('mail.read'), (req, res) => {
    const accountId = typeof req.query.account_id === 'string' ? req.query.account_id : undefined;
    const folder = typeof req.query.folder === 'string' ? req.query.folder : 'INBOX';
    const query = typeof req.query.q === 'string' ? req.query.q : undefined;
    const unreadOnly = req.query.unread_only === 'true';
    const limit = req.query.limit ? Number(req.query.limit) : 50;

    const messages = db.listMessages({
      account_id: accountId,
      folder,
      query,
      unread_only: unreadOnly,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    res.json({ messages });
  });

  router.get('/messages/:id', requireScope('mail.read'), (req, res) => {
    const msg = db.getMessage(String(req.params.id));
    if (!msg) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    res.json({ message: msg });
  });

  router.patch('/messages/:id/read', requireScope('mail.read'), (req, res) => {
    const isRead = Boolean(req.body?.is_read ?? true);
    const updated = db.setMessageRead(String(req.params.id), isRead);
    if (!updated) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    res.json({ ok: true, is_read: isRead });
  });

  // ---------- Outbox (Drafts / AI Approval Queue / Scheduled / Sent) ----------

  router.get('/outbox', requireScope('mail.read'), (req, res) => {
    const accountId = typeof req.query.account_id === 'string' ? req.query.account_id : undefined;
    const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
    const statuses = statusParam
      ? (statusParam.split(',').map((s) => s.trim()) as OutboxStatus[])
      : undefined;

    const items = db.listOutbox({
      account_id: accountId,
      status: statuses && statuses.length === 1 ? statuses[0] : statuses,
    });
    res.json({ items });
  });

  router.post(
    '/outbox',
    asyncHandler(async (req, res) => {
      const parsed = CreateOutboxSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid outbox payload', details: parsed.error.flatten() });
        return;
      }
      const data = parsed.data;
      const auth = req.ouranaAuth!;

      const account = db.getAccountInternal(data.account_id);
      if (!account) {
        res.status(404).json({ error: 'Account not found' });
        return;
      }

      const requiredScope: TokenScope =
        data.mode === 'draft'
          ? 'mail.draft'
          : data.mode === 'propose'
          ? 'mail.schedule'
          : 'mail.send';

      if (!auth.isAdmin && !auth.scopes.includes(requiredScope)) {
        res.status(403).json({
          error: `Insufficient token scope: mode '${data.mode}' requires '${requiredScope}'.`,
          required_scope: requiredScope,
        });
        return;
      }

      let normalizedSchedule: string | null = null;
      if (typeof data.scheduled_for === 'string') {
        try {
          normalizedSchedule = parseStrictScheduledFor(data.scheduled_for, data.timezone);
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : 'Invalid scheduled_for timestamp',
          });
          return;
        }
      }

      if (data.mode === 'schedule' && !normalizedSchedule) {
        res.status(400).json({ error: 'scheduled_for required when mode is schedule' });
        return;
      }

      if (
        (data.mode === 'schedule' || data.mode === 'propose') &&
        normalizedSchedule &&
        isTooFarInPast(normalizedSchedule)
      ) {
        res.status(400).json({
          error: 'scheduled_for cannot be more than 5 minutes in the past.',
        });
        return;
      }

      let status: OutboxStatus = 'draft';
      let scheduledFor: string | null = normalizedSchedule;
      let approvedBy: string | null = null;

      if (data.mode === 'propose') {
        status = 'pending_approval';
      } else if (data.mode === 'schedule') {
        status = 'scheduled';
        approvedBy = auth.actor;
      } else if (data.mode === 'send_now') {
        status = 'scheduled';
        scheduledFor = new Date().toISOString();
        approvedBy = auth.actor;
      }

      let preparedAttachments: PreparedAttachment[] = [];
      if (data.attachments.length > 0) {
        try {
          preparedAttachments = prepareAttachments(data.attachments, {
            isLocalRequest: isDirectLocalHttpRequest(req, { nodeEnv, host }),
            blockedDirs: [db.getDbDir(), db.getAttachmentsDir()],
          });
        } catch (err) {
          if (err instanceof AttachmentError) {
            res.status(err.status).json({ error: err.message });
            return;
          }
          throw err;
        }
      }

      const item = db.createOutboxItem({
        account_id: data.account_id,
        to_addr: data.to_addr,
        cc_addr: data.cc_addr,
        bcc_addr: data.bcc_addr,
        subject: data.subject,
        body_text: data.body_text,
        body_html: data.body_html,
        status,
        scheduled_for: scheduledFor,
        timezone: data.timezone,
        created_by: auth.actor,
        approved_by: approvedBy,
        attachments: preparedAttachments,
      });

      const attNote =
        item.attachments.length > 0
          ? ` [${item.attachments.length} attachment(s): ${item.attachments.map((a) => a.filename).join(', ')}]`
          : '';

      db.logAudit({
        actor: auth.actor,
        action: `outbox.${data.mode}`,
        target_type: 'outbox',
        target_id: item.id,
        details: `To ${data.to_addr}: ${data.subject}${attNote}`,
      });

      if (data.mode === 'send_now') {
        await scheduler.tick();
      }

      const finalItem = db.getOutboxItem(item.id) ?? item;
      res.status(201).json({
        item: finalItem,
        review_url: buildOutboxReviewUrl(publicBaseUrl, finalItem.id, finalItem.status),
      });
    })
  );

  router.patch('/outbox/:id', requireScope('mail.draft'), (req, res) => {
    const parsed = UpdateOutboxSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update payload', details: parsed.error.flatten() });
      return;
    }
    const existing = db.getOutboxItem(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    if (existing.status === 'sent' || existing.status === 'sending') {
      res.status(409).json({ error: 'Cannot edit an already sent or sending email.' });
      return;
    }

    const auth = req.ouranaAuth!;
    // Non-admin tokens may ONLY edit draft or pending_approval items (prevents approval bypass)
    if (
      !auth.isAdmin &&
      existing.status !== 'draft' &&
      existing.status !== 'pending_approval'
    ) {
      res.status(403).json({
        error: `Non-admin tokens may only edit 'draft' or 'pending_approval' items (current status: '${existing.status}').`,
      });
      return;
    }

    const effectiveTimezone = parsed.data.timezone ?? existing.timezone ?? DEFAULT_TIMEZONE;
    const patch: Parameters<OuranaMailDB['updateOutboxItem']>[1] = {};
    if (parsed.data.to_addr !== undefined) patch.to_addr = parsed.data.to_addr;
    if (parsed.data.cc_addr !== undefined) patch.cc_addr = parsed.data.cc_addr;
    if (parsed.data.bcc_addr !== undefined) patch.bcc_addr = parsed.data.bcc_addr;
    if (parsed.data.subject !== undefined) patch.subject = parsed.data.subject;
    if (parsed.data.body_text !== undefined) patch.body_text = parsed.data.body_text;
    if (parsed.data.body_html !== undefined) patch.body_html = parsed.data.body_html;
    if (parsed.data.timezone !== undefined) patch.timezone = parsed.data.timezone;

    if (parsed.data.scheduled_for !== undefined) {
      if (parsed.data.scheduled_for === null) {
        patch.scheduled_for = null;
      } else {
        try {
          const normalized = parseStrictScheduledFor(
            parsed.data.scheduled_for,
            effectiveTimezone
          );
          if (
            (existing.status === 'pending_approval' || existing.status === 'scheduled') &&
            isTooFarInPast(normalized)
          ) {
            res.status(400).json({
              error: 'scheduled_for cannot be more than 5 minutes in the past.',
            });
            return;
          }
          patch.scheduled_for = normalized;
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : 'Invalid scheduled_for timestamp',
          });
          return;
        }
      }
    }

    // Editing a scheduled item: admin keeps scheduled + refreshes approval audit; non-admin resets to pending_approval
    if (existing.status === 'scheduled') {
      if (auth.isAdmin) {
        patch.approved_by = auth.actor;
        patch.approved_at = new Date().toISOString();
      } else {
        patch.status = 'pending_approval';
        patch.approved_by = null;
        patch.approved_at = null;
      }
    }

    // Detect non-admin recipient modifications for audit visibility
    const recipientChanges: string[] = [];
    if (!auth.isAdmin) {
      if (parsed.data.to_addr !== undefined && parsed.data.to_addr !== existing.to_addr) {
        recipientChanges.push(`to: "${existing.to_addr}" -> "${parsed.data.to_addr}"`);
      }
      if (parsed.data.cc_addr !== undefined && parsed.data.cc_addr !== existing.cc_addr) {
        recipientChanges.push(`cc: "${existing.cc_addr}" -> "${parsed.data.cc_addr}"`);
      }
      if (parsed.data.bcc_addr !== undefined && parsed.data.bcc_addr !== existing.bcc_addr) {
        recipientChanges.push(`bcc: "${existing.bcc_addr}" -> "${parsed.data.bcc_addr}"`);
      }
    }

    const updated = db.updateOutboxItem(existing.id, patch);

    if (recipientChanges.length > 0) {
      db.logAudit({
        actor: auth.actor,
        action: 'outbox.recipients_edited',
        target_type: 'outbox',
        target_id: existing.id,
        details: recipientChanges.join('; '),
      });
    }

    db.logAudit({
      actor: auth.actor,
      action: 'outbox.update',
      target_type: 'outbox',
      target_id: existing.id,
      details: existing.status === 'scheduled' ? 'Edited scheduled email' : '',
    });
    res.json({ item: updated });
  });

  router.post(
    '/outbox/:id/approve',
    requireScope('mail.send'),
    asyncHandler(async (req, res) => {
      const parsed = ApproveOutboxSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid approve payload', details: parsed.error.flatten() });
        return;
      }

      const existing = db.getOutboxItem(String(req.params.id));
      if (!existing) {
        res.status(404).json({ error: 'Outbox item not found' });
        return;
      }

      if (!req.ouranaAuth!.isAdmin && !parsed.data.expected_updated_at) {
        res.status(400).json({
          error: 'expected_updated_at is required for non-admin callers',
        });
        return;
      }

      // Optimistic concurrency check: reject if item was modified since reviewer loaded it
      if (
        parsed.data.expected_updated_at !== undefined &&
        parsed.data.expected_updated_at !== existing.updated_at
      ) {
        res.status(409).json({
          error: 'Item changed since you opened it',
          code: 'ITEM_CHANGED',
        });
        return;
      }

      if (existing.status !== 'draft' && existing.status !== 'pending_approval') {
        res.status(409).json({
          error: `Only 'draft' or 'pending_approval' items can be approved (current status: '${existing.status}').`,
        });
        return;
      }

      const effectiveTz = parsed.data.timezone ?? existing.timezone ?? DEFAULT_TIMEZONE;
      let overrideSchedule: string | null = null;
      if (typeof parsed.data.scheduled_for === 'string') {
        try {
          overrideSchedule = parseStrictScheduledFor(parsed.data.scheduled_for, effectiveTz);
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : 'Invalid scheduled_for timestamp',
          });
          return;
        }
      }

      const sendNow = parsed.data.send_now;
      const confirmSendNow = parsed.data.confirm_send_now;
      const targetSchedule = overrideSchedule ?? existing.scheduled_for;

      if (!sendNow && !targetSchedule) {
        res.status(400).json({ error: 'scheduled_for required' });
        return;
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();

      // Past-due guard: don't silently send past-due scheduled items unless explicitly confirmed
      const isPastDue = !sendNow && targetSchedule !== null && Date.parse(targetSchedule) < nowMs;
      if (isPastDue && !confirmSendNow) {
        res.status(409).json({
          error: 'Scheduled time has already passed. Confirm send_now or choose a new time.',
          code: 'SCHEDULE_IN_PAST',
        });
        return;
      }

      const shouldDispatchNow = sendNow || (isPastDue && confirmSendNow);

      db.updateOutboxItem(existing.id, {
        status: 'scheduled',
        scheduled_for: shouldDispatchNow ? now : targetSchedule!,
        timezone: parsed.data.timezone ?? existing.timezone,
        approved_by: req.ouranaAuth!.actor,
        approved_at: now,
        attempt_count: 0,
        next_attempt_at: null,
        error_message: null,
      });

      db.logAudit({
        actor: req.ouranaAuth!.actor,
        action: 'outbox.approve',
        target_type: 'outbox',
        target_id: existing.id,
        details: shouldDispatchNow
          ? 'Approved for immediate send'
          : `Approved for scheduled send (${targetSchedule})`,
      });

      if (shouldDispatchNow) {
        await scheduler.tick(now);
      }

      res.json({ item: db.getOutboxItem(existing.id) });
    })
  );

  router.post('/outbox/:id/reject', requireAdmin, (req, res) => {
    const existing = db.getOutboxItem(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    if (
      existing.status !== 'draft' &&
      existing.status !== 'pending_approval' &&
      existing.status !== 'scheduled'
    ) {
      res.status(409).json({
        error: `Only 'draft', 'pending_approval', or 'scheduled' items can be rejected (current status: '${existing.status}').`,
      });
      return;
    }
    const updated = db.updateOutboxItem(existing.id, {
      status: 'rejected',
      next_attempt_at: null,
      error_message:
        typeof req.body?.reason === 'string' ? req.body.reason : 'Rejected in approval queue',
    });
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'outbox.reject',
      target_type: 'outbox',
      target_id: existing.id,
    });
    res.json({ item: updated });
  });

  router.delete('/outbox/:id', requireAdmin, (req, res) => {
    const id = String(req.params.id);
    const existing = db.getOutboxItem(id);
    const ok = db.deleteOutboxItem(id);
    if (!ok) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'outbox.delete',
      target_type: 'outbox',
      target_id: id,
      details: existing ? `Deleted outbox item to ${existing.to_addr}: ${existing.subject}` : '',
    });
    res.json({ ok: true });
  });

  // ---------- Outbox Attachments ----------

  router.get('/outbox/:id/attachments', requireScope('mail.read'), (req, res) => {
    const existing = db.getOutboxItem(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    res.json({ attachments: existing.attachments });
  });

  router.post('/outbox/:id/attachments', requireScope('mail.draft'), (req, res) => {
    const parsed = AddAttachmentsPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid attachment payload', details: parsed.error.flatten() });
      return;
    }

    const existing = db.getOutboxItem(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    if (existing.status === 'sent' || existing.status === 'sending') {
      res.status(409).json({ error: 'Cannot modify attachments on an already sent or sending email.' });
      return;
    }

    const auth = req.ouranaAuth!;
    if (
      !auth.isAdmin &&
      existing.status !== 'draft' &&
      existing.status !== 'pending_approval'
    ) {
      res.status(403).json({
        error: `Non-admin tokens may only modify attachments on 'draft' or 'pending_approval' items (current status: '${existing.status}').`,
      });
      return;
    }

    const rawInputs =
      'attachments' in parsed.data ? parsed.data.attachments : [parsed.data];

    const existingTotalBytes = existing.attachments.reduce((sum, a) => sum + a.size_bytes, 0);

    let prepared: PreparedAttachment[];
    try {
      prepared = prepareAttachments(rawInputs, {
        isLocalRequest: isDirectLocalHttpRequest(req, { nodeEnv, host }),
        blockedDirs: [db.getDbDir(), db.getAttachmentsDir()],
        existingCount: existing.attachments.length,
        existingTotalBytes,
      });
    } catch (err) {
      if (err instanceof AttachmentError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      throw err;
    }

    let added;
    try {
      added = db.addOutboxAttachments(existing.id, prepared);
    } catch (err) {
      if (err instanceof AttachmentError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      throw err;
    }

    if (existing.status === 'scheduled' && auth.isAdmin) {
      db.updateOutboxItem(existing.id, {
        approved_by: auth.actor,
        approved_at: new Date().toISOString(),
      });
    }

    db.logAudit({
      actor: auth.actor,
      action: 'outbox.attachment_add',
      target_type: 'outbox',
      target_id: existing.id,
      details: added
        .map((a) => `${a.filename} (${a.size_bytes}B, sha256:${a.sha256.slice(0, 12)})`)
        .join('; '),
    });

    const finalItem = db.getOutboxItem(existing.id) ?? existing;
    res.status(201).json({
      attachments: added,
      item: finalItem,
      review_url: buildOutboxReviewUrl(publicBaseUrl, finalItem.id, finalItem.status),
    });
  });

  router.get('/outbox/:id/attachments/:attId/download', requireScope('mail.read'), (req, res) => {
    const outboxId = String(req.params.id);
    const attId = String(req.params.attId);
    const att = db.getOutboxAttachmentInternal(outboxId, attId);
    if (!att || !fs.existsSync(att.storage_path)) {
      res.status(404).json({ error: 'Attachment not found' });
      return;
    }

    const wantInline = req.query.inline === '1' || req.query.inline === 'true';
    const allowInline = wantInline && SAFE_INLINE_PREVIEW_MIMES.has(att.content_type);

    res.setHeader('Content-Type', att.content_type);
    res.setHeader('Content-Length', String(att.size_bytes));
    res.setHeader('Content-Disposition', buildContentDisposition(att.filename, allowInline));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    const stream = fs.createReadStream(att.storage_path);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to read attachment from storage' });
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  });

  router.delete('/outbox/:id/attachments/:attId', requireScope('mail.draft'), (req, res) => {
    const existing = db.getOutboxItem(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    if (existing.status === 'sent' || existing.status === 'sending') {
      res.status(409).json({ error: 'Cannot modify attachments on an already sent or sending email.' });
      return;
    }

    const auth = req.ouranaAuth!;
    if (
      !auth.isAdmin &&
      existing.status !== 'draft' &&
      existing.status !== 'pending_approval'
    ) {
      res.status(403).json({
        error: `Non-admin tokens may only modify attachments on 'draft' or 'pending_approval' items (current status: '${existing.status}').`,
      });
      return;
    }

    const removed = db.deleteOutboxAttachment(existing.id, String(req.params.attId));
    if (!removed) {
      res.status(404).json({ error: 'Attachment not found' });
      return;
    }

    if (existing.status === 'scheduled' && auth.isAdmin) {
      db.updateOutboxItem(existing.id, {
        approved_by: auth.actor,
        approved_at: new Date().toISOString(),
      });
    }

    db.logAudit({
      actor: auth.actor,
      action: 'outbox.attachment_delete',
      target_type: 'outbox',
      target_id: existing.id,
      details: `Removed ${removed.filename} (${removed.id})`,
    });

    res.json({
      ok: true,
      removed,
      item: db.getOutboxItem(existing.id),
    });
  });

  router.post(
    '/scheduler/tick',
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const result = await scheduler.tick();
      res.json({ ok: true, ...result });
    })
  );

  // ---------- Scoped AI / MCP Tokens ----------

  router.get('/tokens', requireAdmin, (_req, res) => {
    res.json({ tokens: db.listApiTokens() });
  });

  router.post('/tokens', requireAdmin, (req, res) => {
    const parsed = CreateTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid token payload', details: parsed.error.flatten() });
      return;
    }
    const { record, plaintextToken } = db.createApiToken(
      parsed.data.name,
      parsed.data.scopes
    );
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'token.create',
      target_type: 'api_token',
      target_id: record.id,
      details: `Scopes: ${record.scopes.join(', ')}`,
    });
    res.status(201).json({
      token: record,
      plaintext_token: plaintextToken,
    });
  });

  router.delete('/tokens/:id', requireAdmin, (req, res) => {
    const revoked = db.revokeApiToken(String(req.params.id));
    if (!revoked) {
      res.status(404).json({ error: 'Token not found or already revoked' });
      return;
    }
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'token.revoke',
      target_type: 'api_token',
      target_id: String(req.params.id),
    });
    res.json({ ok: true });
  });

  // ---------- Audit Logs ----------

  router.get('/audit', requireAdmin, (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    res.json({ logs: db.listAuditLogs(Number.isFinite(limit) ? limit : 50) });
  });

  // ---------- System & Background Lifecycle (Admin Only) ----------

  router.get('/system/instance', requireAdmin, (_req, res) => {
    res.json({
      pid: process.pid,
      supervisor_pid: resolveSupervisorPid(),
      started_at: startedAt,
      nonce: instanceNonce,
      version: serverVersion,
      supervised,
    });
  });

  router.post('/system/shutdown', requireAdmin, (req, res) => {
    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'system.shutdown',
      target_type: 'system',
      target_id: String(process.pid),
      details: 'Graceful shutdown requested via API',
    });
    res.json({ ok: true, nonce: instanceNonce });
    if (deps.system?.onShutdown) {
      setImmediate(() => {
        deps.system?.onShutdown?.();
      });
    }
  });

  router.get(
    '/system/autostart',
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const autostart = deps.system?.getAutostartStatus
        ? await deps.system.getAutostartStatus()
        : await getAutostartStatusForRepo(repoRoot);
      res.json({ autostart });
    })
  );

  router.post(
    '/system/autostart',
    requireAdmin,
    asyncHandler(async (req, res) => {
      const parsed = SetAutostartSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.flatten() });
        return;
      }
      const autostart = deps.system?.setAutostartEnabled
        ? await deps.system.setAutostartEnabled(parsed.data.enabled)
        : await setAutostartEnabledForRepo(parsed.data.enabled, repoRoot);

      if (!autostart.available) {
        res.status(400).json({
          error: 'Auto-start is not available in this environment.',
          autostart,
        });
        return;
      }

      db.logAudit({
        actor: req.ouranaAuth!.actor,
        action: parsed.data.enabled ? 'system.autostart.enable' : 'system.autostart.disable',
        target_type: 'system',
        target_id: autostart.method,
        details: `Auto-start ${autostart.installed ? 'enabled' : 'disabled'} (${autostart.method})`,
      });

      res.json({ ok: true, autostart });
    })
  );

  // ---------- 1-Click Open-Source Sandbox Seed ----------

  router.post('/demo/seed', requireAdmin, (req, res) => {
    const existing = db.listAccounts();
    let demoAccount = existing.find((a) => a.imap_host === 'mock://sandbox');
    if (!demoAccount) {
      demoAccount = db.createAccount({
        label: 'Sandbox Demo',
        display_name: 'Demo Founder',
        email: 'founder@ouranamail.local',
        imap_host: 'mock://sandbox',
        imap_port: 993,
        imap_secure: true,
        smtp_host: 'mock://sandbox',
        smtp_port: 465,
        smtp_secure: true,
        username: 'founder@ouranamail.local',
        password: 'mock-sandbox-password',
      });
    }

    const now = Date.now();
    db.upsertMessage({
      account_id: demoAccount.id,
      folder: 'INBOX',
      uid: 1001,
      from_addr: 'Dr. Alex Rivera <alex.rivera@university.edu>',
      to_addr: demoAccount.email,
      subject: 'Automatic reply: Research Collaboration Inquiry',
      text_body:
        'Thank you for your note. I am currently on leave. Please reach out to Dr. Jordan Patel (j.patel@university.edu) who is covering the digital health study.',
      is_read: false,
      received_at: new Date(now - 2 * 3600_000).toISOString(),
    });

    db.upsertMessage({
      account_id: demoAccount.id,
      folder: 'INBOX',
      uid: 1002,
      from_addr: 'Mentor Team <mentors@accelerator.org>',
      to_addr: demoAccount.email,
      subject: 'Re: Scheduling Our Final Year-End Mentoring Session',
      text_body:
        'Hi! Friday morning at 11:00 AM CT works well for our group. Looking forward to reviewing your Q1 roadmap and patent milestones.',
      is_read: true,
      received_at: new Date(now - 6 * 3600_000).toISOString(),
    });

    const tomorrowMorning = new Date(now + 14 * 3600_000).toISOString();
    db.createOutboxItem({
      account_id: demoAccount.id,
      to_addr: 'j.patel@university.edu',
      subject: 'Follow-Up: Digital Health Trial Advisory Inquiry',
      body_text:
        'Dear Dr. Patel,\n\nI saw in Dr. Rivera’s auto-reply that you are covering the study. I would love to share a quick 2-minute overview of our upcoming randomized pilot and see if you have 15 minutes next week.\n\nWarm regards,\nDemo Founder',
      status: 'pending_approval',
      scheduled_for: tomorrowMorning,
      timezone: 'America/Chicago',
      created_by: 'mcp:antigravity-demo',
    });

    db.logAudit({
      actor: req.ouranaAuth!.actor,
      action: 'demo.seed',
      target_type: 'account',
      target_id: demoAccount.id,
      details: 'Seeded sandbox mailbox, sample inbox messages, and AI approval item',
    });

    res.json({ ok: true, account: demoAccount });
  });

  return router;
}
