import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { encryptSecret, decryptSecret } from './crypto/secrets.js';
import { createApp, AppInstance } from './app.js';

describe('OuranaMail Core Security, Scheduler & MCP Gateway', () => {
  let instance: AppInstance;
  let server: http.Server;
  let baseUrl: string;
  let prevMasterKey: string | undefined;

  beforeAll(() => {
    prevMasterKey = process.env.OURANAMAIL_MASTER_KEY;
    process.env.OURANAMAIL_MASTER_KEY = 'e'.repeat(64);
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
      adminToken: 'test-admin-secret',
    });
    server = http.createServer(instance.app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    instance.scheduler.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    instance.db.close();
  });

  it('encrypts and decrypts secrets with AES-256-GCM and rejects tampering', () => {
    const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const ciphertext = encryptSecret('super-secret-imap-pass', key);
    expect(ciphertext).not.toContain('super-secret-imap-pass');
    expect(decryptSecret(ciphertext, key)).toBe('super-secret-imap-pass');

    // Flip a hex char in ciphertext payload -> must fail authTag check
    const tampered = ciphertext.slice(0, -1) + (ciphertext.endsWith('0') ? '1' : '0');
    expect(() => decryptSecret(tampered, key)).toThrow();
  });

  it('enforces scoped tokens, AI Approval Queue, and Schedule Send worker dispatch', async () => {
    // 1. Create mock account as admin
    const accRes = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'test-admin-secret',
      },
      body: JSON.stringify({
        label: 'Work Mail',
        display_name: 'Alex Rivera',
        email: 'alex@example.com',
        imap_host: 'mock://sandbox',
        imap_port: 993,
        imap_secure: true,
        smtp_host: 'mock://sandbox',
        smtp_port: 465,
        smtp_secure: true,
        username: 'alex@example.com',
        password: 'app-password-123',
      }),
    });
    expect(accRes.status).toBe(201);
    const { account } = (await accRes.json()) as { account: { id: string; password?: string } };
    expect(account.password).toBeUndefined();

    // 2. Mint scoped AI token WITHOUT mail.send
    const tokRes = await fetch(`${baseUrl}/api/tokens`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'test-admin-secret',
      },
      body: JSON.stringify({
        name: 'antigravity-safe',
        scopes: ['mail.read', 'mail.draft', 'mail.schedule'],
      }),
    });
    expect(tokRes.status).toBe(201);
    const { plaintext_token } = (await tokRes.json()) as { plaintext_token: string };
    expect(plaintext_token.startsWith('om_live_')).toBe(true);

    // 3. AI attempts send_now -> MUST be blocked with 403
    const blockedRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintext_token}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'partner@example.org',
        subject: 'Direct Send Attempt',
        body_text: 'Should be blocked',
        mode: 'send_now',
      }),
    });
    expect(blockedRes.status).toBe(403);

    // 4. AI proposes a scheduled email -> lands safely in pending_approval
    const dueTime = new Date(Date.now() + 60_000).toISOString();
    const afterDueTime = new Date(Date.now() + 120_000).toISOString();
    const proposeRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintext_token}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'partner@example.org',
        subject: 'Quarterly Collaboration Sync',
        body_text: 'Hello Dr. Partner',
        mode: 'propose',
        scheduled_for: dueTime,
        timezone: 'America/Los_Angeles',
      }),
    });
    expect(proposeRes.status).toBe(201);
    const { item } = (await proposeRes.json()) as {
      item: { id: string; status: string; created_by: string };
    };
    expect(item.status).toBe('pending_approval');
    expect(item.created_by).toBe('mcp:antigravity-safe');

    // 5. Scheduler tick before human approval must NOT send it
    const tickBefore = await instance.scheduler.tick(afterDueTime);
    expect(tickBefore.sent).toBe(0);

    // 6. Human approves -> scheduler dispatches cleanly when due
    const approveRes = await fetch(`${baseUrl}/api/outbox/${item.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'test-admin-secret',
      },
      body: JSON.stringify({ send_now: false }),
    });
    expect(approveRes.status).toBe(200);

    const tickAfter = await instance.scheduler.tick(afterDueTime);
    expect(tickAfter.sent).toBe(1);

    const finalItem = instance.db.getOutboxItem(item.id);
    expect(finalItem?.status).toBe('sent');
    expect(finalItem?.smtp_message_id).toMatch(/^<mock-/);
  });

  it('serves universal MCP tools over Streamable HTTP /mcp with Bearer auth', async () => {
    const account = instance.db.createAccount({
      label: 'MCP Test',
      display_name: 'Alex Rivera',
      email: 'alex@example.com',
      imap_host: 'mock://sandbox',
      imap_port: 993,
      imap_secure: true,
      smtp_host: 'mock://sandbox',
      smtp_port: 465,
      smtp_secure: true,
      username: 'alex@example.com',
      password: 'secret',
    });

    const { plaintextToken } = instance.db.createApiToken('claude-mcp', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    // Unauthorized MCP request must return 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Call ouranamail_schedule_email via MCP JSON-RPC
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ouranamail_schedule_email',
          arguments: {
            account_id: account.id,
            to: 'colleague@example.edu',
            subject: 'Project Advisory Follow-Up',
            body_text: 'Hello, checking in on next steps...',
            scheduled_for: new Date(Date.now() + 3600_000).toISOString(),
            timezone: 'America/Chicago',
          },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const bodyText = await mcpRes.text();
    expect(bodyText).toContain('pending_approval');

    const queued = instance.db.listOutbox({ status: 'pending_approval' });
    expect(queued.length).toBe(1);
    expect(queued[0].to_addr).toBe('colleague@example.edu');
    expect(queued[0].created_by).toBe('mcp:claude-mcp');
  });
});
