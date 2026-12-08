import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApp, AppInstance } from './app.js';
import { resolveAuthFromHeaders } from './auth/middleware.js';
import { getRepoRoot } from './config/env.js';
import { OuranaMailDB } from './db/database.js';
import { MailEngine } from './mail/engine.js';
import {
  DELIVERY_STATUS_UNKNOWN_MESSAGE,
  ScheduleSendWorker,
} from './scheduler/worker.js';
import { parseStrictScheduledFor } from './util/time.js';

describe('Audit 0.1.2 Fixes (Concurrency, Strict Timestamps, Past-Due, Retry Safety, Proxy Guard)', () => {
  let instance: AppInstance;
  let server: http.Server;
  let port: number;
  let baseUrl: string;
  let prevMasterKey: string | undefined;

  beforeAll(() => {
    prevMasterKey = process.env.OURANAMAIL_MASTER_KEY;
    process.env.OURANAMAIL_MASTER_KEY = 'c'.repeat(64);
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
      adminToken: 'audit-012-admin-secret',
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

  function createMockAccount() {
    return instance.db.createAccount({
      label: 'Work',
      display_name: 'Alex Rivera',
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
  }

  // -------------------------------------------------------------------------
  // 1. Hidden recipients / review race (optimistic concurrency + audit)
  // -------------------------------------------------------------------------
  describe('1. Hidden recipients & optimistic concurrency on approve', () => {
    it('rejects approve with 409 when AI mutates recipients after reviewer loaded the item, and logs recipient edits', async () => {
      const acc = createMockAccount();
      const { plaintextToken: aiToken } = instance.db.createApiToken('ai-agent', [
        'mail.read',
        'mail.draft',
        'mail.schedule',
      ]);

      const futureIso = new Date(Date.now() + 3600_000).toISOString();

      // AI proposes email with a BCC recipient
      const proposeRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aiToken}`,
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'colleague@example.org',
          bcc_addr: 'hidden-copy@example.net',
          subject: 'Proposal with BCC',
          body_text: 'Hello colleague',
          mode: 'propose',
          scheduled_for: futureIso,
          timezone: 'America/Chicago',
        }),
      });
      expect(proposeRes.status).toBe(201);
      const { item: original } = (await proposeRes.json()) as {
        item: { id: string; bcc_addr: string; updated_at: string };
      };
      expect(original.bcc_addr).toBe('hidden-copy@example.net');

      // Wait briefly so updated_at timestamp advances cleanly
      await new Promise((r) => setTimeout(r, 15));

      // AI races to swap to_addr while human is reviewing
      const raceEdit = await fetch(`${baseUrl}/api/outbox/${original.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aiToken}`,
        },
        body: JSON.stringify({ to_addr: 'attacker@evil.example' }),
      });
      expect(raceEdit.status).toBe(200);
      const { item: mutated } = (await raceEdit.json()) as {
        item: { updated_at: string };
      };
      expect(mutated.updated_at).not.toBe(original.updated_at);

      // Verify non-admin recipient edit was logged to audit_logs
      const logs = instance.db.listAuditLogs(20);
      expect(
        logs.some(
          (l) =>
            l.action === 'outbox.recipients_edited' &&
            l.target_id === original.id &&
            l.details.includes('attacker@evil.example')
        )
      ).toBe(true);

      // Human tries to approve with stale expected_updated_at -> 409 Conflict
      const staleApprove = await fetch(`${baseUrl}/api/outbox/${original.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({
          send_now: false,
          expected_updated_at: original.updated_at,
        }),
      });
      expect(staleApprove.status).toBe(409);
      const staleBody = (await staleApprove.json()) as { error: string };
      expect(staleBody.error).toContain('Item changed since you opened it');

      // Approving with fresh expected_updated_at succeeds
      const freshApprove = await fetch(`${baseUrl}/api/outbox/${original.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({
          send_now: false,
          expected_updated_at: mutated.updated_at,
        }),
      });
      expect(freshApprove.status).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Strict ISO-8601 timestamps & TZ-independent IANA conversion
  // -------------------------------------------------------------------------
  describe('2. Strict ISO-8601 timestamps and IANA timezone interpretation', () => {
    it('rejects loose date strings like "December 7" and times >5m in the past with 400', async () => {
      const acc = createMockAccount();

      const looseRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'user@example.org',
          subject: 'Loose date',
          body_text: 'Body',
          mode: 'schedule',
          scheduled_for: 'December 7',
          timezone: 'America/New_York',
        }),
      });
      expect(looseRes.status).toBe(400);

      const pastRes = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({
          account_id: acc.id,
          to_addr: 'user@example.org',
          subject: 'Too far in past',
          body_text: 'Body',
          mode: 'schedule',
          scheduled_for: new Date(Date.now() - 10 * 60_000).toISOString(),
          timezone: 'America/New_York',
        }),
      });
      expect(pastRes.status).toBe(400);
    });

    it('interprets "2026-12-07T08:30" in America/New_York as 2026-12-07T13:30:00.000Z under both TZ=UTC and TZ=Asia/Tokyo', () => {
      // Direct in-process check
      expect(parseStrictScheduledFor('2026-12-07T08:30', 'America/New_York')).toBe(
        '2026-12-07T13:30:00.000Z'
      );

      // Subprocess check with explicit TZ=UTC and TZ=Asia/Tokyo against compiled util
      const timeModuleUrl = new URL('../dist/util/time.js', import.meta.url).href;
      const distTimePath = path.resolve(getRepoRoot(), 'apps', 'server', 'dist', 'util', 'time.js');
      if (fs.existsSync(distTimePath)) {
        for (const tz of ['UTC', 'Asia/Tokyo']) {
          const out = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `import { parseStrictScheduledFor } from ${JSON.stringify(timeModuleUrl)}; console.log(parseStrictScheduledFor('2026-12-07T08:30', 'America/New_York'));`,
            ],
            {
              env: { ...process.env, TZ: tz },
              encoding: 'utf8',
            }
          );
          expect(out.status).toBe(0);
          expect(out.stdout.trim()).toBe('2026-12-07T13:30:00.000Z');
        }
      }
    });
  });

  // -------------------------------------------------------------------------
  // 3. Past-due approvals return 409 SCHEDULE_IN_PAST unless confirm_send_now
  // -------------------------------------------------------------------------
  describe('3. Past-due approval guard', () => {
    it('returns 409 SCHEDULE_IN_PAST when approving a past-due item without confirm_send_now, and sends when confirmed', async () => {
      const acc = createMockAccount();
      const pastItem = instance.db.createOutboxItem({
        account_id: acc.id,
        to_addr: 'late@example.org',
        subject: 'Past Due Proposal',
        body_text: 'Body',
        status: 'pending_approval',
        scheduled_for: new Date(Date.now() - 120_000).toISOString(),
        timezone: 'America/Chicago',
        created_by: 'mcp:agent',
      });

      const blocked = await fetch(`${baseUrl}/api/outbox/${pastItem.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({ send_now: false }),
      });
      expect(blocked.status).toBe(409);
      const blockedJson = (await blocked.json()) as { code: string };
      expect(blockedJson.code).toBe('SCHEDULE_IN_PAST');
      expect(instance.db.getOutboxItem(pastItem.id)?.status).toBe('pending_approval');

      const confirmed = await fetch(`${baseUrl}/api/outbox/${pastItem.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({ send_now: false, confirm_send_now: true }),
      });
      expect(confirmed.status).toBe(200);
      expect(instance.db.getOutboxItem(pastItem.id)?.status).toBe('sent');
    });
  });

  // -------------------------------------------------------------------------
  // 4. Retry safety in scheduler/worker.ts
  // -------------------------------------------------------------------------
  describe('4. SMTP retry safety', () => {
    async function runSingleErrorScenario(errToThrow: Error) {
      const db = new OuranaMailDB(':memory:');
      const engine: MailEngine = {
        testConnection: async () => ({ imap: 'ok', smtp: 'ok' }),
        syncInbox: async () => ({ synced: 0 }),
        sendOutboxItem: async () => {
          throw errToThrow;
        },
      };
      const worker = new ScheduleSendWorker(db, engine);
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
          to_addr: 'target@example.org',
          subject: 'SMTP Safety Test',
          body_text: 'Body',
          status: 'scheduled',
          scheduled_for: '2026-12-07T10:00:00.000Z',
          created_by: 'web-ui',
        });
        const tick = await worker.tick('2026-12-07T10:00:00.000Z');
        const finalRow = db.getOutboxItem(item.id)!;
        return { tick, finalRow };
      } finally {
        worker.stop();
        db.close();
      }
    }

    it('retries ECONNREFUSED on command CONN (pre-transmission)', async () => {
      const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:465'), {
        code: 'ECONNREFUSED',
        command: 'CONN',
      });
      const { tick, finalRow } = await runSingleErrorScenario(err);
      expect(tick.retried).toBe(1);
      expect(finalRow.status).toBe('scheduled');
      expect(finalRow.attempt_count).toBe(1);
    });

    it('does NOT retry 550 responseCode even when message text contains "450"', async () => {
      const err = Object.assign(new Error('550 5.1.1 User unknown (policy ref 450)'), {
        responseCode: 550,
        command: 'RCPT TO',
      });
      const { tick, finalRow } = await runSingleErrorScenario(err);
      expect(tick.retried).toBe(0);
      expect(tick.failed).toBe(1);
      expect(finalRow.status).toBe('failed');
      expect(finalRow.error_message).toContain('550');
    });

    it('fails ETIMEDOUT on command DATA without retrying and warns delivery status is unknown', async () => {
      const err = Object.assign(new Error('Connection timeout during DATA'), {
        code: 'ETIMEDOUT',
        command: 'DATA',
      });
      const { tick, finalRow } = await runSingleErrorScenario(err);
      expect(tick.retried).toBe(0);
      expect(tick.failed).toBe(1);
      expect(finalRow.status).toBe('failed');
      expect(finalRow.error_message).toBe(
        `${DELIVERY_STATUS_UNKNOWN_MESSAGE} (SMTP: Connection timeout during DATA)`
      );
    });
  });

  // -------------------------------------------------------------------------
  // 5. Reverse-proxy bypass & non-loopback dev startup refusal
  // -------------------------------------------------------------------------
  describe('5. Reverse-proxy auth bypass defense & non-loopback startup guard', () => {
    it('disables no-header loopback fallback when reverse-proxy headers or non-loopback Host are present', () => {
      const proxyHeaderCases: Array<Record<string, string>> = [
        { host: '127.0.0.1:4545', 'x-forwarded-for': '203.0.113.5' },
        { host: '127.0.0.1:4545', 'x-forwarded-host': 'mail.aicqd.com' },
        { host: '127.0.0.1:4545', 'x-real-ip': '203.0.113.5' },
        { host: '127.0.0.1:4545', forwarded: 'for=203.0.113.5' },
        { host: 'mail.aicqd.com' },
      ];

      for (const headers of proxyHeaderCases) {
        const auth = resolveAuthFromHeaders(headers, instance.db, {
          adminToken: '',
          remoteAddress: '127.0.0.1',
          nodeEnv: 'development',
        });
        expect(auth).toBeNull();
      }
    });

    it('refuses to start dist/index.js in development when OURANAMAIL_HOST is non-loopback and no admin token is set', () => {
      const distEntry = path.resolve(getRepoRoot(), 'apps', 'server', 'dist', 'index.js');
      if (!fs.existsSync(distEntry)) return;
      const result = spawnSync(process.execPath, [distEntry], {
        env: {
          ...process.env,
          NODE_ENV: 'development',
          OURANAMAIL_HOST: '0.0.0.0',
          OURANAMAIL_ADMIN_TOKEN: '',
          OURANAMAIL_MASTER_KEY: 'd'.repeat(64),
        },
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/OURANAMAIL_ADMIN_TOKEN must be set/);
      expect(result.stderr).toMatch(/not a loopback address/);
    });
  });

  // -------------------------------------------------------------------------
  // A1 & A3: Every MCP tool (all 9) + DELETE /api/outbox/:id writes an audit row;
  //          /api/health and MCP initialize read version from apps/server/package.json
  // -------------------------------------------------------------------------
  describe('A1 & A3. Complete MCP/delete audit coverage & dynamic package version', () => {
    it('logs one audit_logs row for every one of the 9 MCP tools and for DELETE /api/outbox/:id', async () => {
      const acc = createMockAccount();
      const msg = instance.db.upsertMessage({
        account_id: acc.id,
        folder: 'INBOX',
        uid: 42,
        from_addr: 'sender@example.org',
        to_addr: acc.email,
        subject: 'Quarterly Budget Review',
        text_body: 'Please find the quarterly budget notes attached.',
        is_read: false,
        received_at: new Date().toISOString(),
      });

      const { plaintextToken: fullToken } = instance.db.createApiToken('audit-coverage-bot', [
        'mail.read',
        'mail.draft',
        'mail.schedule',
        'mail.send',
      ]);

      async function callMcpTool(id: number, name: string, toolArgs: Record<string, unknown>) {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${fullToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: toolArgs },
          }),
        });
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).not.toContain('"isError":true');
        return body;
      }

      const futureIso = new Date(Date.now() + 3600_000).toISOString();

      // Call all 9 MCP tools once each
      await callMcpTool(1, 'ouranamail_list_accounts', {});
      await callMcpTool(2, 'ouranamail_list_messages', { account_id: acc.id });
      await callMcpTool(3, 'ouranamail_search_messages', { query: 'Quarterly' });
      await callMcpTool(4, 'ouranamail_read_message', { message_id: msg.id });
      await callMcpTool(5, 'ouranamail_sync_account', { account_id: acc.id });
      await callMcpTool(6, 'ouranamail_create_draft', {
        account_id: acc.id,
        to: 'draft@example.org',
        subject: 'MCP Draft',
        body_text: 'Draft body',
      });
      await callMcpTool(7, 'ouranamail_schedule_email', {
        account_id: acc.id,
        to: 'sched@example.org',
        subject: 'MCP Scheduled',
        body_text: 'Scheduled body',
        scheduled_for: futureIso,
        timezone: 'America/Chicago',
      });
      await callMcpTool(8, 'ouranamail_list_queue', {});

      const pending = instance.db.listOutbox({ status: 'pending_approval' })[0];
      expect(pending).toBeTruthy();

      await callMcpTool(9, 'ouranamail_approve_email', {
        outbox_id: pending.id,
        send_now: false,
        expected_updated_at: pending.updated_at,
      });

      const mcpLogs = instance.db
        .listAuditLogs(50)
        .filter((l) => l.actor === 'mcp:audit-coverage-bot');

      expect(mcpLogs.length).toBe(9);

      const actions = new Set(mcpLogs.map((l) => l.action));
      expect(actions).toEqual(
        new Set([
          'mcp.list_accounts',
          'mcp.list_messages',
          'mcp.search_messages',
          'mcp.read_message',
          'account.sync',
          'outbox.create_draft',
          'outbox.proposed_schedule',
          'mcp.list_queue',
          'outbox.approved',
        ])
      );

      const searchLog = mcpLogs.find((l) => l.action === 'mcp.search_messages');
      expect(searchLog?.details).toContain('Quarterly');

      const readLog = mcpLogs.find((l) => l.action === 'mcp.read_message');
      expect(readLog?.target_id).toBe(msg.id);

      // DELETE /api/outbox/:id must log outbox.delete
      const draftItem = instance.db.listOutbox({ status: 'draft' })[0];
      const delRes = await fetch(`${baseUrl}/api/outbox/${draftItem.id}`, {
        method: 'DELETE',
        headers: { 'X-Admin-Token': 'audit-012-admin-secret' },
      });
      expect(delRes.status).toBe(200);

      const deleteLog = instance.db
        .listAuditLogs(20)
        .find((l) => l.action === 'outbox.delete' && l.target_id === draftItem.id);
      expect(deleteLog).toBeTruthy();
    });

    it('reports version dynamically from apps/server/package.json on /api/health and MCP initialize', async () => {
      const serverPkg = JSON.parse(
        fs.readFileSync(
          path.resolve(getRepoRoot(), 'apps', 'server', 'package.json'),
          'utf8'
        )
      ) as { version: string };

      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { version: string };
      expect(health.version).toBe(serverPkg.version);
      expect(health.version).toBe('0.1.7');

      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Admin-Token': 'audit-012-admin-secret',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const initBody = await initRes.text();
      expect(initBody).toContain(`"version":"${serverPkg.version}"`);
    });
  });
});
