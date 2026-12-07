import { Request, Response, NextFunction, RequestHandler, Router } from 'express';
import { z } from 'zod';
import {
  createAuthMiddleware,
  requireAdmin,
  requireScope,
} from '../auth/middleware.js';
import { OuranaMailDB } from '../db/database.js';
import { MailEngine } from '../mail/engine.js';
import { ScheduleSendWorker } from '../scheduler/worker.js';
import { ALL_SCOPES, OutboxStatus, TokenScope } from '../types.js';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const OptionalScheduledForSchema = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? null : val),
  z
    .string()
    .refine((s) => !Number.isNaN(Date.parse(s)), {
      message: 'scheduled_for must be a valid ISO-8601 date string',
    })
    .transform((s) => new Date(s).toISOString())
    .nullable()
    .optional()
);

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

const CreateOutboxSchema = z.object({
  account_id: z.string().min(1),
  to_addr: z.string().min(3),
  cc_addr: z.string().optional().default(''),
  bcc_addr: z.string().optional().default(''),
  subject: z.string().min(1),
  body_text: z.string().min(1),
  body_html: z.string().optional().default(''),
  mode: z.enum(['draft', 'propose', 'schedule', 'send_now']).default('draft'),
  scheduled_for: OptionalScheduledForSchema,
  timezone: z.string().optional().default('America/Chicago'),
});

const UpdateOutboxSchema = z.object({
  to_addr: z.string().min(3).optional(),
  cc_addr: z.string().optional(),
  bcc_addr: z.string().optional(),
  subject: z.string().min(1).optional(),
  body_text: z.string().min(1).optional(),
  body_html: z.string().optional(),
  scheduled_for: OptionalScheduledForSchema,
  timezone: z.string().optional(),
});

const ApproveOutboxSchema = z.object({
  send_now: z.boolean().optional().default(false),
  scheduled_for: OptionalScheduledForSchema,
});

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(80),
  scopes: z
    .array(z.enum(['mail.read', 'mail.draft', 'mail.schedule', 'mail.send']))
    .min(1),
});

export function createApiRouter(deps: {
  db: OuranaMailDB;
  mailEngine: MailEngine;
  scheduler: ScheduleSendWorker;
  adminToken?: string;
  nodeEnv?: string;
}): Router {
  const { db, mailEngine, scheduler, adminToken, nodeEnv } = deps;
  const router = Router();

  // Public health & capability metadata
  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      name: 'OuranaMail',
      version: '0.1.1',
      public_url: process.env.OURANAMAIL_PUBLIC_URL || 'http://localhost:4545',
      admin_auth_required: Boolean(
        (adminToken ?? process.env.OURANAMAIL_ADMIN_TOKEN ?? '').trim()
      ),
      supported_scopes: ALL_SCOPES,
    });
  });

  // Protect all remaining /api routes
  router.use(createAuthMiddleware(db, { adminToken, nodeEnv }));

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

      if (data.mode === 'schedule' && !data.scheduled_for) {
        res.status(400).json({ error: 'scheduled_for required when mode is schedule' });
        return;
      }

      let status: OutboxStatus = 'draft';
      let scheduledFor: string | null = data.scheduled_for ?? null;
      let approvedBy: string | null = null;

      if (data.mode === 'propose') {
        status = 'pending_approval';
        scheduledFor = data.scheduled_for ?? null;
      } else if (data.mode === 'schedule') {
        status = 'scheduled';
        scheduledFor = data.scheduled_for!;
        approvedBy = auth.actor;
      } else if (data.mode === 'send_now') {
        status = 'scheduled';
        scheduledFor = new Date().toISOString();
        approvedBy = auth.actor;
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
      });

      db.logAudit({
        actor: auth.actor,
        action: `outbox.${data.mode}`,
        target_type: 'outbox',
        target_id: item.id,
        details: `To ${data.to_addr}: ${data.subject}`,
      });

      if (data.mode === 'send_now') {
        await scheduler.tick();
      }

      res.status(201).json({ item: db.getOutboxItem(item.id) ?? item });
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

    const patch: Parameters<OuranaMailDB['updateOutboxItem']>[1] = { ...parsed.data };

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

    const updated = db.updateOutboxItem(existing.id, patch);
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

      if (existing.status !== 'draft' && existing.status !== 'pending_approval') {
        res.status(409).json({
          error: `Only 'draft' or 'pending_approval' items can be approved (current status: '${existing.status}').`,
        });
        return;
      }

      const sendNow = parsed.data.send_now;
      const targetSchedule = parsed.data.scheduled_for ?? existing.scheduled_for;

      if (!sendNow && !targetSchedule) {
        res.status(400).json({ error: 'scheduled_for required' });
        return;
      }

      const now = new Date().toISOString();

      db.updateOutboxItem(existing.id, {
        status: 'scheduled',
        scheduled_for: sendNow ? now : targetSchedule!,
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
        details: sendNow
          ? 'Approved for immediate send'
          : `Approved for scheduled send (${targetSchedule})`,
      });

      if (sendNow) {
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
    const ok = db.deleteOutboxItem(String(req.params.id));
    if (!ok) {
      res.status(404).json({ error: 'Outbox item not found' });
      return;
    }
    res.json({ ok: true });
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
