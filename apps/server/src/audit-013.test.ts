import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp, AppInstance } from './app.js';
import { getRepoRoot } from './config/env.js';
import { getOrCreateAdminToken } from './crypto/secrets.js';
import { OuranaMailDB } from './db/database.js';
import { MailEngine } from './mail/engine.js';
import {
  DELIVERY_STATUS_UNKNOWN_MESSAGE,
  ScheduleSendWorker,
} from './scheduler/worker.js';

interface LaunchLibModule {
  computeBuildStamp: (repoRoot: string) => {
    version: string;
    lockHash: string;
    sourceHash: string;
  };
  writeBuildStamp: (
    repoRoot: string,
    stamp: { version: string; lockHash: string; sourceHash: string }
  ) => void;
  decideLaunchActions: (repoRoot: string) => {
    needsInstall: boolean;
    needsBuild: boolean;
    reasons: string[];
    stamp: { version: string; lockHash: string; sourceHash: string };
  };
  readHostFromEnvFile: (repoRoot: string, env?: NodeJS.ProcessEnv) => string;
  readPortFromEnvFile: (repoRoot: string, env?: NodeJS.ProcessEnv) => number;
}

describe('Audit 0.1.3 Fixes (Launcher Stamp, Zero Loopback Fallback, dotenv.parse, Approve Concurrency, SMTP Diagnostics)', () => {
  let instance: AppInstance;
  let server: http.Server;
  let baseUrl: string;
  let launchLib: LaunchLibModule;
  let prevMasterKey: string | undefined;

  beforeAll(async () => {
    prevMasterKey = process.env.OURANAMAIL_MASTER_KEY;
    process.env.OURANAMAIL_MASTER_KEY = 'b'.repeat(64);
    const libPath = path.resolve(getRepoRoot(), 'scripts', 'launch-lib.mjs');
    launchLib = (await import(pathToFileURL(libPath).href)) as LaunchLibModule;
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
      adminToken: 'audit-013-admin-secret',
      nodeEnv: 'development',
    });
    server = http.createServer(instance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    instance.scheduler.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    instance.db.close();
  });

  // -------------------------------------------------------------------------
  // 1. Launcher build stamp detects source & lockfile changes on upgrade
  // -------------------------------------------------------------------------
  it('1. Launcher stamp triggers rebuild when a source file changes and reinstall when lockfile changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-stamp-'));
    try {
      fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps', 'server', 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps', 'server', 'dist'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps', 'web', 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps', 'web', 'dist'), { recursive: true });

      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '0.1.3' }));
      fs.writeFileSync(path.join(tmp, 'package-lock.json'), '{"lockfileVersion":3}');
      fs.writeFileSync(path.join(tmp, 'apps', 'server', 'package.json'), '{"version":"0.1.3"}');
      fs.writeFileSync(path.join(tmp, 'apps', 'server', 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'apps', 'server', 'src', 'index.ts'), 'export const v = 1;');
      fs.writeFileSync(path.join(tmp, 'apps', 'server', 'dist', 'index.js'), '// built');
      fs.writeFileSync(path.join(tmp, 'apps', 'web', 'package.json'), '{"version":"0.1.3"}');
      fs.writeFileSync(path.join(tmp, 'apps', 'web', 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(tmp, 'apps', 'web', 'src', 'App.tsx'), 'export const A = 1;');
      fs.writeFileSync(path.join(tmp, 'apps', 'web', 'dist', 'index.html'), '<html></html>');

      // Write clean build stamp -> neither install nor build needed
      const initialStamp = launchLib.computeBuildStamp(tmp);
      launchLib.writeBuildStamp(tmp, initialStamp);

      const cleanPlan = launchLib.decideLaunchActions(tmp);
      expect(cleanPlan.needsInstall).toBe(false);
      expect(cleanPlan.needsBuild).toBe(false);

      // Modify a source file -> launcher MUST decide to rebuild (without unnecessary reinstall)
      fs.writeFileSync(path.join(tmp, 'apps', 'server', 'src', 'index.ts'), 'export const v = 2;');
      const srcChangePlan = launchLib.decideLaunchActions(tmp);
      expect(srcChangePlan.needsInstall).toBe(false);
      expect(srcChangePlan.needsBuild).toBe(true);
      expect(srcChangePlan.reasons).toContain('source files changed');

      // Modify package-lock.json -> launcher MUST decide to reinstall AND rebuild
      fs.writeFileSync(path.join(tmp, 'package-lock.json'), '{"lockfileVersion":3,"rev":2}');
      const lockChangePlan = launchLib.decideLaunchActions(tmp);
      expect(lockChangePlan.needsInstall).toBe(true);
      expect(lockChangePlan.needsBuild).toBe(true);
      expect(lockChangePlan.reasons).toContain('package-lock.json changed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 2. Zero unauthenticated loopback fallback (nginx proxy_pass defense)
  //    + persistent auto-generated data/.admin-token
  // -------------------------------------------------------------------------
  it('2. Blocks unauthenticated loopback requests (nginx default proxy_pass) and persists auto-generated .admin-token', async () => {
    // Request directly from 127.0.0.1 with Host 127.0.0.1 and zero headers -> 401
    const res = await fetch(`${baseUrl}/api/accounts`);
    expect(res.status).toBe(401);

    // Auto-generation and persistence of data/.admin-token
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-admintok-'));
    const tokenFile = path.join(tmp, '.admin-token');
    try {
      const first = getOrCreateAdminToken({
        env: { NODE_ENV: 'development' },
        tokenFilePath: tokenFile,
      });
      expect(first.source).toBe('generated');
      expect(first.token.length).toBeGreaterThanOrEqual(24);
      expect(fs.existsSync(tokenFile)).toBe(true);

      const second = getOrCreateAdminToken({
        env: { NODE_ENV: 'development' },
        tokenFilePath: tokenFile,
      });
      expect(second.source).toBe('file');
      expect(second.token).toBe(first.token);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 4. Launcher .env parsing via dotenv.parse handles empty OURANAMAIL_HOST=
  // -------------------------------------------------------------------------
  it('4. Falls back to 127.0.0.1 and 4545 when .env contains empty OURANAMAIL_HOST= and PORT=', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-dotenv-'));
    try {
      fs.writeFileSync(
        path.join(tmp, '.env'),
        'OURANAMAIL_HOST=\nPORT=\n# comment\n',
        'utf8'
      );
      expect(launchLib.readHostFromEnvFile(tmp, {})).toBe('127.0.0.1');
      expect(launchLib.readPortFromEnvFile(tmp, {})).toBe(4545);

      fs.writeFileSync(
        path.join(tmp, '.env'),
        'OURANAMAIL_HOST=0.0.0.0\nPORT=4646\n',
        'utf8'
      );
      expect(launchLib.readHostFromEnvFile(tmp, {})).toBe('0.0.0.0');
      expect(launchLib.readPortFromEnvFile(tmp, {})).toBe(4646);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 5. Non-admin callers MUST supply expected_updated_at on approve (400 if missing)
  // -------------------------------------------------------------------------
  it('5. Returns 400 when a non-admin caller omits expected_updated_at on REST or MCP approve', async () => {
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

    const item = instance.db.createOutboxItem({
      account_id: acc.id,
      to_addr: 'colleague@example.org',
      subject: 'Needs Concurrency Token',
      body_text: 'Body',
      status: 'pending_approval',
      scheduled_for: new Date(Date.now() + 3600_000).toISOString(),
      timezone: 'America/Chicago',
      created_by: 'mcp:bot',
    });

    const { plaintextToken: nonAdminSendToken } = instance.db.createApiToken('send-bot', [
      'mail.read',
      'mail.send',
    ]);

    // REST approve without expected_updated_at -> 400
    const restRes = await fetch(`${baseUrl}/api/outbox/${item.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${nonAdminSendToken}`,
      },
      body: JSON.stringify({ send_now: false }),
    });
    expect(restRes.status).toBe(400);
    const restBody = (await restRes.json()) as { error: string };
    expect(restBody.error).toContain('expected_updated_at');

    // MCP approve without expected_updated_at -> error mentioning 400 & expected_updated_at
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${nonAdminSendToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 55,
        method: 'tools/call',
        params: {
          name: 'ouranamail_approve_email',
          arguments: { outbox_id: item.id, send_now: false },
        },
      }),
    });
    const mcpText = await mcpRes.text();
    expect(mcpText).toContain('expected_updated_at is required');
  });

  // -------------------------------------------------------------------------
  // 6. Delivery status unknown preserves original SMTP error details
  // -------------------------------------------------------------------------
  it('6. Preserves the original SMTP error after DELIVERY_STATUS_UNKNOWN_MESSAGE', async () => {
    const db = new OuranaMailDB(':memory:');
    const engine: MailEngine = {
      testConnection: async () => ({ imap: 'ok', smtp: 'ok' }),
      syncInbox: async () => ({ synced: 0 }),
      sendOutboxItem: async () => {
        throw Object.assign(new Error('socket hang up after DATA'), {
          code: 'ECONNRESET',
        });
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
        subject: 'Unknown Delivery Diag',
        body_text: 'Body',
        status: 'scheduled',
        scheduled_for: '2026-12-07T10:00:00.000Z',
        created_by: 'web-ui',
      });

      const res = await worker.tick('2026-12-07T10:00:00.000Z');
      expect(res.failed).toBe(1);
      const row = db.getOutboxItem(item.id)!;
      expect(row.status).toBe('failed');
      expect(row.error_message).toBe(
        `${DELIVERY_STATUS_UNKNOWN_MESSAGE} (SMTP: socket hang up after DATA)`
      );
    } finally {
      worker.stop();
      db.close();
    }
  });
});
