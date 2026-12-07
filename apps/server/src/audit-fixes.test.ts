import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp, AppInstance } from './app.js';
import {
  isLoopbackAddress,
  resolveAuthFromHeaders,
  timingSafeTokenEqual,
} from './auth/middleware.js';
import { loadRepoEnv, resolveDbPath, getRepoRoot } from './config/env.js';
import {
  ENV_EXAMPLE_PLACEHOLDER_KEY,
  getMasterKey,
  isValidHex64,
} from './crypto/secrets.js';
import { OuranaMailDB, STUCK_SENDING_ERROR_MESSAGE } from './db/database.js';
import { MailEngine } from './mail/engine.js';
import { ScheduleSendWorker } from './scheduler/worker.js';

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('Audit 2026-12 Security & Correctness Fixes', () => {
  let instance: AppInstance;
  let server: http.Server;
  let port: number;
  let baseUrl: string;
  let prevMasterKey: string | undefined;

  beforeAll(() => {
    prevMasterKey = process.env.OURANAMAIL_MASTER_KEY;
    process.env.OURANAMAIL_MASTER_KEY = 'f'.repeat(64);
  });

  afterAll(() => {
    if (prevMasterKey === undefined) {
      delete process.env.OURANAMAIL_MASTER_KEY;
    } else {
      process.env.OURANAMAIL_MASTER_KEY = prevMasterKey;
    }
  });

  beforeEach(async () => {
    instance = createApp({
      dbPath: ':memory:',
      adminToken: 'audit-admin-secret-token',
      publicUrl: 'https://mail.aicqd.com',
      nodeEnv: 'development',
    });
    server = http.createServer(instance.app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    instance.scheduler.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    instance.db.close();
  });

  // -------------------------------------------------------------------------
  // #1 Auth, Loopback Fallback, Foreign Origin, Host DNS-Rebinding, Timing-Safe
  // -------------------------------------------------------------------------
  describe('1. Auth hardening, CORS allow-list, and DNS-rebinding defense', () => {
    it('never grants unauthenticated admin access even on loopback in development', () => {
      expect(isLoopbackAddress('127.0.0.1')).toBe(true);
      expect(isLoopbackAddress('::1')).toBe(true);
      expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
      expect(isLoopbackAddress('192.168.1.25')).toBe(false);
      expect(isLoopbackAddress('203.0.113.10')).toBe(false);

      // Non-loopback with blank admin token must be rejected
      const remoteAuth = resolveAuthFromHeaders({}, instance.db, {
        adminToken: '',
        remoteAddress: '203.0.113.10',
        nodeEnv: 'development',
      });
      expect(remoteAuth).toBeNull();

      // Production with blank admin token must be rejected even on loopback
      const prodAuth = resolveAuthFromHeaders({ host: '127.0.0.1:4545' }, instance.db, {
        adminToken: '',
        remoteAddress: '127.0.0.1',
        nodeEnv: 'production',
      });
      expect(prodAuth).toBeNull();

      // Even direct loopback in development with Host 127.0.0.1 and no headers must be rejected
      const devLoopback = resolveAuthFromHeaders({ host: '127.0.0.1:4545' }, instance.db, {
        adminToken: '',
        remoteAddress: '127.0.0.1',
        nodeEnv: 'development',
      });
      expect(devLoopback).toBeNull();
    });

    it('rejects foreign Origin with 403, emits no CORS headers, and blocks token minting', async () => {
      // Spin up a localhost dev instance with open loopback fallback
      const devInst = createApp({
        dbPath: ':memory:',
        adminToken: '',
        nodeEnv: 'development',
      });
      const devServer = http.createServer(devInst.app);
      await new Promise<void>((resolve) => devServer.listen(0, '127.0.0.1', () => resolve()));
      const devPort = (devServer.address() as AddressInfo).port;

      try {
        const res = await rawHttpRequest({
          port: devPort,
          method: 'POST',
          path: '/api/tokens',
          headers: {
            Host: `127.0.0.1:${devPort}`,
            Origin: 'https://evil-site.example',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'stolen', scopes: ['mail.send'] }),
        });

        expect(res.status).toBe(403);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(devInst.db.listApiTokens().length).toBe(0);

        // Foreign origin on /mcp is also blocked with 403
        const mcpRes = await rawHttpRequest({
          port: devPort,
          method: 'POST',
          path: '/mcp',
          headers: {
            Host: `127.0.0.1:${devPort}`,
            Origin: 'https://evil-site.example',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(mcpRes.status).toBe(403);
        expect(mcpRes.headers['access-control-allow-origin']).toBeUndefined();

        // Allowed Vite dev origin succeeds with CORS header
        const viteRes = await rawHttpRequest({
          port: devPort,
          method: 'GET',
          path: '/api/health',
          headers: {
            Host: `127.0.0.1:${devPort}`,
            Origin: 'http://localhost:5175',
          },
        });
        expect(viteRes.status).toBe(200);
        expect(viteRes.headers['access-control-allow-origin']).toBe('http://localhost:5175');
      } finally {
        devInst.scheduler.stop();
        await new Promise<void>((resolve) => devServer.close(() => resolve()));
        devInst.db.close();
      }
    });

    it('rejects DNS-rebinding Host headers with 403', async () => {
      const res = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/api/health',
        headers: {
          Host: 'rebind.attacker.example:4545',
        },
      });
      expect(res.status).toBe(403);

      // Configured OURANAMAIL_PUBLIC_URL host is allowed
      const allowedHostRes = await rawHttpRequest({
        port,
        method: 'GET',
        path: '/api/health',
        headers: {
          Host: 'mail.aicqd.com',
        },
      });
      expect(allowedHostRes.status).toBe(200);
    });

    it('compares admin tokens using timingSafeTokenEqual', () => {
      expect(timingSafeTokenEqual('secret-123', 'secret-123')).toBe(true);
      expect(timingSafeTokenEqual('secret-123', 'secret-124')).toBe(false);
      expect(timingSafeTokenEqual('short', 'much-longer-secret')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // #2 Root .env loading & repo-root DB path resolution
  // -------------------------------------------------------------------------
  describe('2. Root .env and relative DB path resolution', () => {
    it('resolves relative OURANAMAIL_DB_PATH against the repo root, not cwd', () => {
      const repoRoot = getRepoRoot();
      const resolved = resolveDbPath('./data/ouranamail.db');
      expect(resolved).toBe(path.resolve(repoRoot, 'data', 'ouranamail.db'));
      expect(resolveDbPath(':memory:')).toBe(':memory:');
    });

    it('loads .env explicitly from the supplied repo root directory', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-env-'));
      try {
        fs.writeFileSync(
          path.join(tmpDir, '.env'),
          'OURANAMAIL_TEST_ENV_VAR=loaded-from-root\n',
          'utf8'
        );
        delete process.env.OURANAMAIL_TEST_ENV_VAR;
        const result = loadRepoEnv(tmpDir);
        expect(result.loadedFrom).toBe(path.join(tmpDir, '.env'));
        expect(process.env.OURANAMAIL_TEST_ENV_VAR).toBe('loaded-from-root');
      } finally {
        delete process.env.OURANAMAIL_TEST_ENV_VAR;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // -------------------------------------------------------------------------
  // #4 Human-approval bypass fix on PATCH /api/outbox/:id
  // -------------------------------------------------------------------------
  describe('4. Human-approval bypass protection', () => {
    it('blocks a mail.draft token from editing an already-scheduled (approved) email', async () => {
      const acc = instance.db.createAccount({
        label: 'Work',
        display_name: 'Alex',
        email: 'alex@example.com',
        imap_host: 'mock://sandbox',
        imap_port: 993,
        imap_secure: true,
        smtp_host: 'mock://sandbox',
        smtp_port: 465,
        smtp_secure: true,
        username: 'alex@example.com',
        password: 'pw',
      });

      const { plaintextToken: draftToken } = instance.db.createApiToken('draft-only', [
        'mail.read',
        'mail.draft',
      ]);

      const approved = instance.db.createOutboxItem({
        account_id: acc.id,
        to_addr: 'trusted@example.org',
        subject: 'Approved Note',
        body_text: 'Original approved body',
        status: 'scheduled',
        scheduled_for: '2026-12-10T15:00:00.000Z',
        created_by: 'web-ui',
        approved_by: 'web-ui',
      });

      // mail.draft token tries to hijack recipient of approved email -> 403
      const hijackRes = await fetch(`${baseUrl}/api/outbox/${approved.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${draftToken}`,
        },
        body: JSON.stringify({ to_addr: 'attacker@evil.example' }),
      });
      expect(hijackRes.status).toBe(403);
      expect(instance.db.getOutboxItem(approved.id)?.to_addr).toBe('trusted@example.org');

      // Admin editing scheduled item keeps it scheduled and re-records approved_by/approved_at
      const adminEdit = await fetch(`${baseUrl}/api/outbox/${approved.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ subject: 'Updated by Admin' }),
      });
      expect(adminEdit.status).toBe(200);
      const updated = instance.db.getOutboxItem(approved.id)!;
      expect(updated.status).toBe('scheduled');
      expect(updated.subject).toBe('Updated by Admin');
      expect(updated.approved_by).toBe('web-ui');
      expect(updated.approved_at).toBeTruthy();
    });
  });

  // -------------------------------------------------------------------------
  // #6 scheduled_for validation, UTC normalization & DB migration
  // -------------------------------------------------------------------------
  describe('6. scheduled_for validation and UTC normalization', () => {
    it('rejects invalid dates with 400, treats "" as null, and normalizes offset timestamps so tick() does not send early', async () => {
      const acc = instance.db.createAccount({
        label: 'Work',
        display_name: 'Alex',
        email: 'alex@example.com',
        imap_host: 'mock://sandbox',
        imap_port: 993,
        imap_secure: true,
        smtp_host: 'mock://sandbox',
        smtp_port: 465,
        smtp_secure: true,
        username: 'alex@example.com',
        password: 'pw',
      });

      // Invalid date string -> 400
      const invalidRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'user@example.org',
          subject: 'Bad date',
          body_text: 'Body',
          mode: 'schedule',
          scheduled_for: 'not a date',
        }),
      });
      expect(invalidRes.status).toBe(400);

      // Empty string "" on draft -> normalized to null
      const emptyDraftRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'user@example.org',
          subject: 'Draft empty schedule',
          body_text: 'Body',
          mode: 'draft',
          scheduled_for: '',
        }),
      });
      expect(emptyDraftRes.status).toBe(201);
      const { item: emptyDraft } = (await emptyDraftRes.json()) as {
        item: { scheduled_for: string | null };
      };
      expect(emptyDraft.scheduled_for).toBeNull();

      // Empty string "" on mode='schedule' -> 400
      const emptyScheduleRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'user@example.org',
          subject: 'Schedule empty',
          body_text: 'Body',
          mode: 'schedule',
          scheduled_for: '',
        }),
      });
      expect(emptyScheduleRes.status).toBe(400);

      // Offset timestamp 3 hours in the future:
      // now = 2026-12-07T02:00:00.000Z; scheduled_for = 2026-12-06T23:00:00-06:00 (= 2026-12-07T05:00:00.000Z)
      const offsetRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'future@example.org',
          subject: 'Offset 3h future',
          body_text: 'Should wait until 05:00Z',
          mode: 'schedule',
          scheduled_for: '2026-12-06T23:00:00-06:00',
          timezone: 'America/Chicago',
        }),
      });
      expect(offsetRes.status).toBe(201);
      const { item: offsetItem } = (await offsetRes.json()) as {
        item: { id: string; scheduled_for: string };
      };
      expect(offsetItem.scheduled_for).toBe('2026-12-07T05:00:00.000Z');

      // Tick at 02:00Z (3h before 05:00Z) must NOT send it
      const earlyTick = await instance.scheduler.tick('2026-12-07T02:00:00.000Z');
      expect(earlyTick.sent).toBe(0);
      expect(instance.db.getOutboxItem(offsetItem.id)?.status).toBe('scheduled');

      // Tick at 05:01Z DOES send it
      const dueTick = await instance.scheduler.tick('2026-12-07T05:01:00.000Z');
      expect(dueTick.sent).toBe(1);
      expect(instance.db.getOutboxItem(offsetItem.id)?.status).toBe('sent');
    });

    it('normalizes legacy offset scheduled_for rows during DB migration', () => {
      const db = new OuranaMailDB(':memory:');
      try {
        const acc = db.createAccount({
          label: 'Mig',
          display_name: 'Mig',
          email: 'mig@example.com',
          imap_host: 'mock://sandbox',
          imap_port: 993,
          imap_secure: true,
          smtp_host: 'mock://sandbox',
          smtp_port: 465,
          smtp_secure: true,
          username: 'mig@example.com',
          password: 'pw',
        });
        const item = db.createOutboxItem({
          account_id: acc.id,
          to_addr: 'x@example.org',
          subject: 'Legacy row',
          body_text: 'Body',
          status: 'scheduled',
          scheduled_for: '2026-12-07T05:00:00.000Z',
          created_by: 'web-ui',
        });
        // Simulate legacy raw offset string already in SQLite
        db.db
          .prepare('UPDATE outbox SET scheduled_for = ? WHERE id = ?')
          .run('2026-12-06T23:00:00-06:00', item.id);

        const changed = db.normalizeExistingScheduledTimestamps();
        expect(changed).toBe(1);
        expect(db.getOutboxItem(item.id)?.scheduled_for).toBe('2026-12-07T05:00:00.000Z');
      } finally {
        db.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // #7 & #8 Approve/Reject Guards (400 when missing schedule, 409 on wrong status)
  // -------------------------------------------------------------------------
  describe('7 & 8. Approve/reject status and scheduled_for guards', () => {
    it('returns 400 when approving a draft without scheduled_for (REST & MCP), and 409 on sent/rejected/scheduled items', async () => {
      const acc = instance.db.createAccount({
        label: 'Work',
        display_name: 'Alex',
        email: 'alex@example.com',
        imap_host: 'mock://sandbox',
        imap_port: 993,
        imap_secure: true,
        smtp_host: 'mock://sandbox',
        smtp_port: 465,
        smtp_secure: true,
        username: 'alex@example.com',
        password: 'pw',
      });

      const draft = instance.db.createOutboxItem({
        account_id: acc.id,
        to_addr: 'partner@example.org',
        subject: 'Unscheduled Draft',
        body_text: 'Draft text',
        status: 'draft',
        scheduled_for: null,
        created_by: 'web-ui',
      });

      // REST approve with send_now=false and no scheduled_for -> 400
      const noSchedRes = await fetch(`${baseUrl}/api/outbox/${draft.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ send_now: false }),
      });
      expect(noSchedRes.status).toBe(400);
      expect(instance.db.getOutboxItem(draft.id)?.status).toBe('draft');

      // MCP approve with send_now=false and no scheduled_for -> error containing scheduled_for required
      const { plaintextToken: sendToken } = instance.db.createApiToken('admin-mcp', [
        'mail.read',
        'mail.send',
      ]);
      const mcpNoSched = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${sendToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'ouranamail_approve_email',
            arguments: {
              outbox_id: draft.id,
              send_now: false,
              expected_updated_at: draft.updated_at,
            },
          },
        }),
      });
      const mcpNoSchedBody = await mcpNoSched.text();
      expect(mcpNoSchedBody).toContain('scheduled_for required');

      // Approve with send_now=true -> sent
      const sendNowRes = await fetch(`${baseUrl}/api/outbox/${draft.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ send_now: true }),
      });
      expect(sendNowRes.status).toBe(200);
      expect(instance.db.getOutboxItem(draft.id)?.status).toBe('sent');

      // Re-approving a 'sent' item -> 409 Conflict
      const reApproveSent = await fetch(`${baseUrl}/api/outbox/${draft.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ send_now: true }),
      });
      expect(reApproveSent.status).toBe(409);

      // Rejecting a 'sent' item -> 409 Conflict
      const rejectSent = await fetch(`${baseUrl}/api/outbox/${draft.id}/reject`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ reason: 'too late' }),
      });
      expect(rejectSent.status).toBe(409);

      // Rejecting a 'scheduled' item -> 200 OK, and approving a 'rejected' item -> 409
      const sched = instance.db.createOutboxItem({
        account_id: acc.id,
        to_addr: 'partner@example.org',
        subject: 'Scheduled Email',
        body_text: 'Body',
        status: 'scheduled',
        scheduled_for: '2026-12-20T15:00:00.000Z',
        created_by: 'web-ui',
        approved_by: 'web-ui',
      });

      const approveAlreadySched = await fetch(`${baseUrl}/api/outbox/${sched.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ send_now: true }),
      });
      expect(approveAlreadySched.status).toBe(409);

      const rejectSched = await fetch(`${baseUrl}/api/outbox/${sched.id}/reject`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ reason: 'cancelled' }),
      });
      expect(rejectSched.status).toBe(200);
      expect(instance.db.getOutboxItem(sched.id)?.status).toBe('rejected');

      const reviveRejected = await fetch(`${baseUrl}/api/outbox/${sched.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-admin-secret-token',
        },
        body: JSON.stringify({ send_now: true }),
      });
      expect(reviveRejected.status).toBe(409);
    });
  });

  // -------------------------------------------------------------------------
  // #9 Scheduler robustness: stuck 'sending' recovery + transient SMTP retries
  // -------------------------------------------------------------------------
  describe('9. Scheduler stuck recovery and transient SMTP retry backoff', () => {
    it('recovers items stuck in sending >10m to failed without auto-resending', async () => {
      let sendCalls = 0;
      const mockEngine: MailEngine = {
        testConnection: async () => ({ imap: 'ok', smtp: 'ok' }),
        syncInbox: async () => ({ synced: 0 }),
        sendOutboxItem: async () => {
          sendCalls += 1;
          return { messageId: '<should-not-send>' };
        },
      };

      const db = new OuranaMailDB(':memory:');
      const worker = new ScheduleSendWorker(db, mockEngine);
      try {
        const acc = db.createAccount({
          label: 'Work',
          display_name: 'Alex',
          email: 'alex@example.com',
          imap_host: 'mock://sandbox',
          imap_port: 993,
          imap_secure: true,
          smtp_host: 'mock://sandbox',
          smtp_port: 465,
          smtp_secure: true,
          username: 'alex@example.com',
          password: 'pw',
        });

        const item = db.createOutboxItem({
          account_id: acc.id,
          to_addr: 'stuck@example.org',
          subject: 'Interrupted Send',
          body_text: 'Body',
          status: 'sending',
          scheduled_for: '2026-12-07T00:00:00.000Z',
          created_by: 'web-ui',
        });
        // Force updated_at to 15 minutes before tick time
        db.db
          .prepare('UPDATE outbox SET updated_at = ? WHERE id = ?')
          .run('2026-12-07T00:00:00.000Z', item.id);

        const res = await worker.tick('2026-12-07T00:15:00.000Z');
        expect(res.recovered).toBe(1);
        expect(sendCalls).toBe(0);

        const updated = db.getOutboxItem(item.id)!;
        expect(updated.status).toBe('failed');
        expect(updated.error_message).toBe(STUCK_SENDING_ERROR_MESSAGE);
      } finally {
        worker.stop();
        db.close();
      }
    });

    it('retries transient SMTP errors with 1m/5m/15m backoff up to 3 times, then marks failed', async () => {
      const transientErr = Object.assign(new Error('421 Service temporarily unavailable'), {
        responseCode: 421,
      });
      const failingEngine: MailEngine = {
        testConnection: async () => ({ imap: 'ok', smtp: 'ok' }),
        syncInbox: async () => ({ synced: 0 }),
        sendOutboxItem: async () => {
          throw transientErr;
        },
      };

      const db = new OuranaMailDB(':memory:');
      const worker = new ScheduleSendWorker(db, failingEngine);
      try {
        const acc = db.createAccount({
          label: 'Work',
          display_name: 'Alex',
          email: 'alex@example.com',
          imap_host: 'mock://sandbox',
          imap_port: 993,
          imap_secure: true,
          smtp_host: 'mock://sandbox',
          smtp_port: 465,
          smtp_secure: true,
          username: 'alex@example.com',
          password: 'pw',
        });

        const item = db.createOutboxItem({
          account_id: acc.id,
          to_addr: 'retry@example.org',
          subject: 'Retry Test',
          body_text: 'Body',
          status: 'scheduled',
          scheduled_for: '2026-12-07T10:00:00.000Z',
          created_by: 'web-ui',
        });

        // Attempt 1 at 10:00 -> scheduled retry at 10:01 (+1m)
        const t1 = await worker.tick('2026-12-07T10:00:00.000Z');
        expect(t1.retried).toBe(1);
        let row = db.getOutboxItem(item.id)!;
        expect(row.status).toBe('scheduled');
        expect(row.attempt_count).toBe(1);
        expect(row.next_attempt_at).toBe('2026-12-07T10:01:00.000Z');

        // Tick at 10:00:30 -> too early for retry
        const early = await worker.tick('2026-12-07T10:00:30.000Z');
        expect(early.processed).toBe(0);

        // Attempt 2 at 10:01 -> scheduled retry at 10:06 (+5m)
        const t2 = await worker.tick('2026-12-07T10:01:00.000Z');
        expect(t2.retried).toBe(1);
        row = db.getOutboxItem(item.id)!;
        expect(row.attempt_count).toBe(2);
        expect(row.next_attempt_at).toBe('2026-12-07T10:06:00.000Z');

        // Attempt 3 at 10:06 -> scheduled retry at 10:21 (+15m)
        const t3 = await worker.tick('2026-12-07T10:06:00.000Z');
        expect(t3.retried).toBe(1);
        row = db.getOutboxItem(item.id)!;
        expect(row.attempt_count).toBe(3);
        expect(row.next_attempt_at).toBe('2026-12-07T10:21:00.000Z');

        // Attempt 4 at 10:21 -> retries exhausted -> failed
        const t4 = await worker.tick('2026-12-07T10:21:00.000Z');
        expect(t4.failed).toBe(1);
        row = db.getOutboxItem(item.id)!;
        expect(row.status).toBe('failed');
        expect(row.next_attempt_at).toBeNull();
      } finally {
        worker.stop();
        db.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // #10 crypto/secrets.ts production refusal & dev persistent key generation
  // -------------------------------------------------------------------------
  describe('10. Master key validation and persistent dev key generation', () => {
    it('refuses invalid or placeholder OURANAMAIL_MASTER_KEY in production', () => {
      expect(() =>
        getMasterKey({ env: { NODE_ENV: 'production' } })
      ).toThrow(/64-character hex/);

      expect(() =>
        getMasterKey({
          env: {
            NODE_ENV: 'production',
            OURANAMAIL_MASTER_KEY: ENV_EXAMPLE_PLACEHOLDER_KEY,
          },
        })
      ).toThrow(/64-character hex/);

      expect(() =>
        getMasterKey({
          env: {
            NODE_ENV: 'production',
            OURANAMAIL_MASTER_KEY: 'too-short-not-hex',
          },
        })
      ).toThrow(/64-character hex/);

      const validHex = 'a'.repeat(64);
      expect(
        getMasterKey({
          env: { NODE_ENV: 'production', OURANAMAIL_MASTER_KEY: validHex },
        })
      ).toBe(validHex);
    });

    it('refuses to start dist/index.js in production when OURANAMAIL_ADMIN_TOKEN is blank', () => {
      const distEntry = path.resolve(getRepoRoot(), 'apps', 'server', 'dist', 'index.js');
      if (!fs.existsSync(distEntry)) return;
      const result = spawnSync(process.execPath, [distEntry], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          OURANAMAIL_ADMIN_TOKEN: '',
          OURANAMAIL_MASTER_KEY: 'b'.repeat(64),
        },
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/OURANAMAIL_ADMIN_TOKEN must be set/);
    });

    it('auto-generates and persists a random 64-hex-char dev key when unset', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-key-'));
      const keyFile = path.join(tmpDir, '.master-key');
      try {
        const key1 = getMasterKey({
          env: { NODE_ENV: 'development' },
          keyFilePath: keyFile,
        });
        expect(isValidHex64(key1)).toBe(true);
        expect(fs.existsSync(keyFile)).toBe(true);

        const key2 = getMasterKey({
          env: { NODE_ENV: 'development' },
          keyFilePath: keyFile,
        });
        expect(key2).toBe(key1);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // -------------------------------------------------------------------------
  // #12 Express async error handler returns JSON 500
  // -------------------------------------------------------------------------
  describe('12. Express error handling middleware', () => {
    it('returns clean JSON 500 when an async handler throws unexpectedly', async () => {
      const crashingEngine: MailEngine = {
        testConnection: async () => ({ imap: 'ok', smtp: 'ok' }),
        syncInbox: async () => ({ synced: 0 }),
        sendOutboxItem: async () => ({ messageId: '<ok>' }),
      };
      const errInst = createApp({
        dbPath: ':memory:',
        mailEngine: crashingEngine,
        adminToken: 'secret',
      });
      // Inject a throwing async route before the final error middleware by testing DB close crash
      const acc = errInst.db.createAccount({
        label: 'Test',
        display_name: 'Test',
        email: 't@example.com',
        imap_host: 'mock://sandbox',
        imap_port: 993,
        imap_secure: true,
        smtp_host: 'mock://sandbox',
        smtp_port: 465,
        smtp_secure: true,
        username: 't@example.com',
        password: 'pw',
      });
      // Close DB to force an unexpected synchronous/async throw in GET /api/accounts
      errInst.db.close();
      const errServer = http.createServer(errInst.app);
      await new Promise<void>((resolve) => errServer.listen(0, '127.0.0.1', () => resolve()));
      const errPort = (errServer.address() as AddressInfo).port;
      try {
        const res = await rawHttpRequest({
          port: errPort,
          method: 'GET',
          path: '/api/accounts',
          headers: {
            Host: `127.0.0.1:${errPort}`,
            'X-Admin-Token': 'secret',
          },
        });
        expect(res.status).toBe(500);
        expect(res.headers['content-type']).toMatch(/application\/json/);
        const parsed = JSON.parse(res.body) as { error: string };
        expect(parsed.error).toBeTruthy();
        expect(acc.id).toBeTruthy();
      } finally {
        errInst.scheduler.stop();
        await new Promise<void>((resolve) => errServer.close(() => resolve()));
      }
    });
  });
});
