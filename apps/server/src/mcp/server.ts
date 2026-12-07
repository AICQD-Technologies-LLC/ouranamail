import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AuthContext } from '../auth/middleware.js';
import { getServerVersion } from '../config/env.js';
import { OuranaMailDB } from '../db/database.js';
import { MailEngine } from '../mail/engine.js';
import { ScheduleSendWorker } from '../scheduler/worker.js';
import { TokenScope } from '../types.js';
import {
  DEFAULT_TIMEZONE,
  isTooFarInPast,
  isValidIanaTimeZone,
  parseStrictScheduledFor,
} from '../util/time.js';

function assertScope(auth: AuthContext, scope: TokenScope): void {
  if (!auth.isAdmin && !auth.scopes.includes(scope)) {
    throw new Error(
      `Permission denied: token '${auth.actor}' lacks required scope '${scope}'. Granted: [${auth.scopes.join(', ')}]`
    );
  }
}

function textResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function createOuranaMailMcpServer(deps: {
  db: OuranaMailDB;
  mailEngine: MailEngine;
  scheduler: ScheduleSendWorker;
  auth: AuthContext;
}): McpServer {
  const { db, mailEngine, scheduler, auth } = deps;

  const server = new McpServer({
    name: 'ouranamail',
    version: getServerVersion(),
  });

  server.tool(
    'ouranamail_list_accounts',
    'List configured OuranaMail email accounts (returns safe metadata only, never passwords).',
    {},
    async () => {
      assertScope(auth, 'mail.read');
      const accounts = db.listAccounts();
      db.logAudit({
        actor: auth.actor,
        action: 'mcp.list_accounts',
        target_type: 'account',
        details: `Listed ${accounts.length} account(s)`,
      });
      return textResult({ accounts });
    }
  );

  server.tool(
    'ouranamail_list_messages',
    'List synced email messages from OuranaMail.',
    {
      account_id: z.string().optional().describe('Optional account ID filter'),
      folder: z.string().optional().default('INBOX'),
      unread_only: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    async (args) => {
      assertScope(auth, 'mail.read');
      const messages = db
        .listMessages({
          account_id: args.account_id,
          folder: args.folder,
          unread_only: args.unread_only,
          limit: args.limit,
        })
        .map((m) => ({
          id: m.id,
          account_id: m.account_id,
          from: m.from_addr,
          to: m.to_addr,
          subject: m.subject,
          snippet: m.snippet,
          is_read: Boolean(m.is_read),
          received_at: m.received_at,
        }));
      db.logAudit({
        actor: auth.actor,
        action: 'mcp.list_messages',
        target_type: 'message',
        target_id: args.account_id ?? null,
        details: `folder=${args.folder}, unread_only=${args.unread_only}, count=${messages.length}`,
      });
      return textResult({ count: messages.length, messages });
    }
  );

  server.tool(
    'ouranamail_search_messages',
    'Search synced emails by sender, recipient, subject, or body keyword.',
    {
      query: z.string().min(1).describe('Search query text'),
      account_id: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional().default(15),
    },
    async (args) => {
      assertScope(auth, 'mail.read');
      const messages = db
        .listMessages({
          account_id: args.account_id,
          query: args.query,
          limit: args.limit,
        })
        .map((m) => ({
          id: m.id,
          account_id: m.account_id,
          from: m.from_addr,
          to: m.to_addr,
          subject: m.subject,
          snippet: m.snippet,
          received_at: m.received_at,
        }));
      db.logAudit({
        actor: auth.actor,
        action: 'mcp.search_messages',
        target_type: 'message',
        target_id: args.account_id ?? null,
        details: `query="${args.query}", count=${messages.length}`,
      });
      return textResult({ count: messages.length, messages });
    }
  );

  server.tool(
    'ouranamail_read_message',
    'Read the full headers and plain-text body of a specific email message by ID.',
    {
      message_id: z.string().min(1),
    },
    async (args) => {
      assertScope(auth, 'mail.read');
      const msg = db.getMessage(args.message_id);
      if (!msg) {
        throw new Error(`Message '${args.message_id}' not found.`);
      }
      db.logAudit({
        actor: auth.actor,
        action: 'mcp.read_message',
        target_type: 'message',
        target_id: msg.id,
        details: `Read message "${msg.subject}"`,
      });
      return textResult({
        id: msg.id,
        account_id: msg.account_id,
        from: msg.from_addr,
        to: msg.to_addr,
        cc: msg.cc_addr,
        subject: msg.subject,
        received_at: msg.received_at,
        is_read: Boolean(msg.is_read),
        body_text: msg.text_body,
      });
    }
  );

  server.tool(
    'ouranamail_sync_account',
    'Trigger a live IMAP inbox sync for an email account.',
    {
      account_id: z.string().min(1),
      max_messages: z.number().int().min(1).max(100).optional().default(30),
    },
    async (args) => {
      assertScope(auth, 'mail.read');
      const account = db.getAccountInternal(args.account_id);
      if (!account) throw new Error(`Account '${args.account_id}' not found.`);
      const result = await mailEngine.syncInbox(account, args.max_messages);
      db.logAudit({
        actor: auth.actor,
        action: 'account.sync',
        target_type: 'account',
        target_id: account.id,
        details: `Synced ${result.synced} message(s)`,
      });
      return textResult({ account_id: account.id, ...result });
    }
  );

  server.tool(
    'ouranamail_create_draft',
    'Create an editable draft email inside OuranaMail (does not send).',
    {
      account_id: z.string().min(1),
      to: z.string().min(3),
      cc: z.string().optional().default(''),
      bcc: z.string().optional().default(''),
      subject: z.string().min(1),
      body_text: z.string().min(1),
      timezone: z.string().optional().default(DEFAULT_TIMEZONE),
    },
    async (args) => {
      assertScope(auth, 'mail.draft');
      if (!isValidIanaTimeZone(args.timezone)) {
        throw new Error(`400 Bad Request: Invalid IANA timezone '${args.timezone}'.`);
      }
      const account = db.getAccountInternal(args.account_id);
      if (!account) throw new Error(`Account '${args.account_id}' not found.`);
      const item = db.createOutboxItem({
        account_id: args.account_id,
        to_addr: args.to,
        cc_addr: args.cc,
        bcc_addr: args.bcc,
        subject: args.subject,
        body_text: args.body_text,
        status: 'draft',
        timezone: args.timezone,
        created_by: auth.actor,
      });
      db.logAudit({
        actor: auth.actor,
        action: 'outbox.create_draft',
        target_type: 'outbox',
        target_id: item.id,
        details: `Draft to ${args.to}: ${args.subject}`,
      });
      return textResult({ draft: item });
    }
  );

  server.tool(
    'ouranamail_schedule_email',
    'Queue an email for scheduled delivery. By default require_approval=true places it in the Human-in-the-Loop AI Approval Queue until approved. scheduled_for must be ISO-8601 with Z or offset; if omitted, interpreted in `timezone`.',
    {
      account_id: z.string().min(1),
      to: z.string().min(3),
      cc: z.string().optional().default(''),
      bcc: z.string().optional().default(''),
      subject: z.string().min(1),
      body_text: z.string().min(1),
      scheduled_for: z
        .string()
        .describe('ISO-8601 with Z or offset; if omitted, interpreted in `timezone`'),
      timezone: z
        .string()
        .optional()
        .default(DEFAULT_TIMEZONE)
        .describe('Valid IANA timezone (e.g. America/New_York, America/Chicago)'),
      require_approval: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Defaults to true (lands in AI Approval Queue). Setting false requires mail.send scope.'
        ),
    },
    async (args) => {
      assertScope(auth, 'mail.schedule');
      if (!isValidIanaTimeZone(args.timezone)) {
        throw new Error(`400 Bad Request: Invalid IANA timezone '${args.timezone}'.`);
      }
      const account = db.getAccountInternal(args.account_id);
      if (!account) throw new Error(`Account '${args.account_id}' not found.`);

      const normalizedSchedule = parseStrictScheduledFor(args.scheduled_for, args.timezone);
      if (isTooFarInPast(normalizedSchedule)) {
        throw new Error(
          '400 Bad Request: scheduled_for cannot be more than 5 minutes in the past.'
        );
      }

      let status: 'pending_approval' | 'scheduled' = 'pending_approval';
      let approvedBy: string | null = null;

      if (args.require_approval === false) {
        assertScope(auth, 'mail.send');
        status = 'scheduled';
        approvedBy = auth.actor;
      }

      const item = db.createOutboxItem({
        account_id: args.account_id,
        to_addr: args.to,
        cc_addr: args.cc,
        bcc_addr: args.bcc,
        subject: args.subject,
        body_text: args.body_text,
        status,
        scheduled_for: normalizedSchedule,
        timezone: args.timezone,
        created_by: auth.actor,
        approved_by: approvedBy,
      });

      db.logAudit({
        actor: auth.actor,
        action:
          status === 'pending_approval'
            ? 'outbox.proposed_schedule'
            : 'outbox.scheduled_direct',
        target_type: 'outbox',
        target_id: item.id,
        details: `To ${args.to} for ${normalizedSchedule} (${args.timezone})`,
      });

      return textResult({
        outbox_item: item,
        note:
          status === 'pending_approval'
            ? 'Queued in OuranaMail AI Approval Queue. A human must click Approve before sending.'
            : 'Approved and scheduled for automatic delivery by OuranaMail Scheduler.',
      });
    }
  );

  server.tool(
    'ouranamail_list_queue',
    'Inspect OuranaMail drafts, pending AI approvals, scheduled emails, and sent history.',
    {
      status: z
        .enum([
          'draft',
          'pending_approval',
          'scheduled',
          'sending',
          'sent',
          'failed',
          'rejected',
        ])
        .optional(),
      account_id: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional().default(30),
    },
    async (args) => {
      assertScope(auth, 'mail.read');
      const items = db.listOutbox({
        account_id: args.account_id,
        status: args.status,
        limit: args.limit,
      });
      db.logAudit({
        actor: auth.actor,
        action: 'mcp.list_queue',
        target_type: 'outbox',
        target_id: args.account_id ?? null,
        details: `status=${args.status ?? 'all'}, count=${items.length}`,
      });
      return textResult({ count: items.length, items });
    }
  );

  server.tool(
    'ouranamail_approve_email',
    'Approve a draft or pending_approval email so the scheduler dispatches it (requires mail.send scope). scheduled_for must be ISO-8601 with Z or offset; if omitted, interpreted in `timezone`.',
    {
      outbox_id: z.string().min(1),
      send_now: z.boolean().optional().default(false),
      confirm_send_now: z
        .boolean()
        .optional()
        .default(false)
        .describe('Required to confirm immediate dispatch if scheduled_for is already in the past'),
      scheduled_for: z
        .string()
        .optional()
        .describe('ISO-8601 with Z or offset; if omitted, interpreted in `timezone`'),
      timezone: z.string().optional(),
      expected_updated_at: z
        .string()
        .optional()
        .describe('Optimistic concurrency guard: must match the item updated_at if provided'),
    },
    async (args) => {
      assertScope(auth, 'mail.send');
      const existing = db.getOutboxItem(args.outbox_id);
      if (!existing) throw new Error(`Outbox item '${args.outbox_id}' not found.`);

      if (!auth.isAdmin && !args.expected_updated_at) {
        throw new Error(
          '400 Bad Request: expected_updated_at is required for non-admin callers.'
        );
      }

      if (
        args.expected_updated_at !== undefined &&
        args.expected_updated_at !== existing.updated_at
      ) {
        throw new Error('409 Conflict: Item changed since you opened it');
      }

      if (existing.status !== 'draft' && existing.status !== 'pending_approval') {
        throw new Error(
          `409 Conflict: Only 'draft' or 'pending_approval' items can be approved (current status: '${existing.status}').`
        );
      }

      const effectiveTz = args.timezone ?? existing.timezone ?? DEFAULT_TIMEZONE;
      if (!isValidIanaTimeZone(effectiveTz)) {
        throw new Error(`400 Bad Request: Invalid IANA timezone '${effectiveTz}'.`);
      }

      let normalizedOverride: string | null = null;
      if (args.scheduled_for !== undefined && args.scheduled_for.trim() !== '') {
        normalizedOverride = parseStrictScheduledFor(args.scheduled_for, effectiveTz);
      }

      const targetSchedule = normalizedOverride ?? existing.scheduled_for;
      if (!args.send_now && !targetSchedule) {
        throw new Error('400 Bad Request: scheduled_for required when send_now is false.');
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const isPastDue =
        !args.send_now && targetSchedule !== null && Date.parse(targetSchedule) < nowMs;
      if (isPastDue && !args.confirm_send_now) {
        throw new Error(
          '409 Conflict (SCHEDULE_IN_PAST): Scheduled time has already passed. Pass confirm_send_now=true or pick a new scheduled_for.'
        );
      }

      const shouldDispatchNow = args.send_now || (isPastDue && args.confirm_send_now);

      const updated = db.updateOutboxItem(args.outbox_id, {
        status: 'scheduled',
        scheduled_for: shouldDispatchNow ? now : targetSchedule!,
        timezone: effectiveTz,
        approved_by: auth.actor,
        approved_at: now,
        attempt_count: 0,
        next_attempt_at: null,
        error_message: null,
      });

      db.logAudit({
        actor: auth.actor,
        action: 'outbox.approved',
        target_type: 'outbox',
        target_id: args.outbox_id,
        details: shouldDispatchNow
          ? 'Approved for immediate send'
          : `Approved for scheduled send (${targetSchedule})`,
      });

      let dispatch = null;
      if (shouldDispatchNow) {
        dispatch = await scheduler.tick(now);
      }

      return textResult({
        outbox_item: db.getOutboxItem(args.outbox_id) ?? updated,
        dispatch,
      });
    }
  );

  return server;
}
