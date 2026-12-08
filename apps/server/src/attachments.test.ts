import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp, AppInstance } from './app.js';
import { isSensitiveRealPath } from './attachments/store.js';
import { serverAllowsLocalPathAttachments } from './config/env.js';
import { MCP_SERVER_INSTRUCTIONS } from './mcp/server.js';

function parseMcpRawRpc(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
}

function parseMcpToolJson(rawText: string): Record<string, unknown> {
  // StreamableHTTPServerTransport may reply as JSON or SSE ("data: {...}")
  const trimmed = rawText.trim();
  let rpc: { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
  if (trimmed.startsWith('{')) {
    rpc = JSON.parse(trimmed);
  } else {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    rpc = JSON.parse(dataLines[dataLines.length - 1]);
  }
  if (rpc.error) {
    throw new Error(`MCP RPC error: ${JSON.stringify(rpc.error)}`);
  }
  const contentText = rpc.result?.content?.[0]?.text ?? '';
  if (rpc.result?.isError) {
    throw new Error(`MCP tool error: ${contentText}`);
  }
  return JSON.parse(contentText) as Record<string, unknown>;
}

describe('OuranaMail Automatic Attachments (MCP, REST API, Storage, Security & Delivery)', () => {
  let instance: AppInstance;
  let server: http.Server;
  let baseUrl: string;
  let tempWorkDir: string;
  let prevMasterKey: string | undefined;
  let prevRoots: string | undefined;

  beforeAll(() => {
    prevMasterKey = process.env.OURANAMAIL_MASTER_KEY;
    prevRoots = process.env.OURANAMAIL_ATTACHMENT_ROOTS;
    process.env.OURANAMAIL_MASTER_KEY = 'a'.repeat(64);
    delete process.env.OURANAMAIL_ATTACHMENT_ROOTS;
  });

  afterAll(() => {
    if (prevMasterKey === undefined) {
      delete process.env.OURANAMAIL_MASTER_KEY;
    } else {
      process.env.OURANAMAIL_MASTER_KEY = prevMasterKey;
    }
    if (prevRoots === undefined) {
      delete process.env.OURANAMAIL_ATTACHMENT_ROOTS;
    } else {
      process.env.OURANAMAIL_ATTACHMENT_ROOTS = prevRoots;
    }
  });

  beforeEach(async () => {
    delete process.env.OURANAMAIL_ATTACHMENT_ROOTS;
    tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-att-test-'));
    instance = createApp({
      dbPath: ':memory:',
      adminToken: 'att-test-admin-secret',
      nodeEnv: 'development',
    });
    server = http.createServer(instance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    instance.scheduler.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    instance.db.close();
    fs.rmSync(tempWorkDir, { recursive: true, force: true });
  });

  function createMockAccount() {
    return instance.db.createAccount({
      label: 'Work',
      display_name: 'Shawn Ding',
      email: 'shawn@example.com',
      imap_host: 'mock://sandbox',
      imap_port: 993,
      imap_secure: true,
      smtp_host: 'mock://sandbox',
      smtp_port: 465,
      smtp_secure: true,
      username: 'shawn@example.com',
      password: 'pw',
    });
  }

  async function callMcpTool(
    token: string,
    toolName: string,
    args: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    return fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...(extraHeaders ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: args,
        },
      }),
    });
  }

  it('automatically attaches local files via MCP ouranamail_create_draft and preserves immutable snapshot', async () => {
    const account = createMockAccount();
    const { plaintextToken } = instance.db.createApiToken('antigravity-local', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    const pdfBytes = Buffer.from('%PDF-1.4\n%Mock Specific Aims PDF content\n%%EOF\n', 'utf8');
    const expectedSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    const sourcePdfPath = path.join(tempWorkDir, '01_Specific_Aims.pdf');
    fs.writeFileSync(sourcePdfPath, pdfBytes);

    const mcpRes = await callMcpTool(plaintextToken, 'ouranamail_create_draft', {
      account_id: account.id,
      to: 'collaborator@university.edu',
      subject: 'Draft with automatic PDF attachment',
      body_text: 'Please see attached Specific Aims.',
      attachments: [{ path: sourcePdfPath }],
    });
    expect(mcpRes.status).toBe(200);
    const payload = parseMcpToolJson(await mcpRes.text());
    const draft = payload.draft as {
      id: string;
      status: string;
      attachments: Array<{
        id: string;
        filename: string;
        content_type: string;
        size_bytes: number;
        sha256: string;
        storage_path?: string;
      }>;
    };

    expect(draft.status).toBe('draft');
    expect(draft.attachments).toHaveLength(1);
    expect(draft.attachments[0].filename).toBe('01_Specific_Aims.pdf');
    expect(draft.attachments[0].content_type).toBe('application/pdf');
    expect(draft.attachments[0].size_bytes).toBe(pdfBytes.length);
    expect(draft.attachments[0].sha256).toBe(expectedSha);
    // Internal storage_path must NEVER leak in public API/MCP responses
    expect(draft.attachments[0].storage_path).toBeUndefined();

    // Even if the source file is deleted afterward, the managed snapshot remains intact for proofreading & sending
    fs.unlinkSync(sourcePdfPath);

    // Download & inline preview endpoints return exact bytes with safe headers
    const dlRes = await fetch(
      `${baseUrl}/api/outbox/${draft.id}/attachments/${draft.attachments[0].id}/download?inline=1`,
      { headers: { 'X-Admin-Token': 'att-test-admin-secret' } }
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-type')).toBe('application/pdf');
    expect(dlRes.headers.get('content-disposition')).toContain('inline');
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    expect(downloaded.equals(pdfBytes)).toBe(true);

    // Human approves and sends now -> succeeds cleanly with attachment verified on disk
    const approveRes = await fetch(`${baseUrl}/api/outbox/${draft.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'att-test-admin-secret',
      },
      body: JSON.stringify({ send_now: true }),
    });
    expect(approveRes.status).toBe(200);
    const { item: sentItem } = (await approveRes.json()) as {
      item: { status: string; attachments: unknown[] };
    };
    expect(sentItem.status).toBe('sent');
    expect(sentItem.attachments).toHaveLength(1);
  });

  it('supports adding/removing attachments on existing drafts via MCP and enforces optimistic concurrency', async () => {
    const account = createMockAccount();
    const { plaintextToken } = instance.db.createApiToken('agent-drafts', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    // Create empty draft first
    const createRes = await callMcpTool(plaintextToken, 'ouranamail_create_draft', {
      account_id: account.id,
      to: 'reviewer@nih.gov',
      subject: 'Initial Draft',
      body_text: 'Draft text',
    });
    const { draft } = parseMcpToolJson(await createRes.text()) as {
      draft: { id: string; updated_at: string; attachments: unknown[] };
    };
    expect(draft.attachments).toHaveLength(0);
    const staleUpdatedAt = draft.updated_at;

    // Attach a base64 file via ouranamail_add_attachments
    const sampleBytes = Buffer.from('Hello summary statement', 'utf8');
    const addRes = await callMcpTool(plaintextToken, 'ouranamail_add_attachments', {
      outbox_id: draft.id,
      attachments: [
        {
          filename: 'summary.txt',
          content_base64: sampleBytes.toString('base64'),
          content_type: 'text/plain',
        },
      ],
    });
    expect(addRes.status).toBe(200);
    const addPayload = parseMcpToolJson(await addRes.text()) as {
      attachments: Array<{ id: string; filename: string }>;
      outbox_item: { updated_at: string; attachments: Array<{ id: string }> };
    };
    expect(addPayload.attachments).toHaveLength(1);
    expect(addPayload.outbox_item.attachments).toHaveLength(1);
    expect(addPayload.outbox_item.updated_at).not.toBe(staleUpdatedAt);

    // Stale expected_updated_at must fail with 409 ITEM_CHANGED (prevents sneaky attachment swap before approve)
    const staleApprove = await fetch(`${baseUrl}/api/outbox/${draft.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'att-test-admin-secret',
      },
      body: JSON.stringify({
        send_now: true,
        expected_updated_at: staleUpdatedAt,
      }),
    });
    expect(staleApprove.status).toBe(409);

    // Remove attachment via MCP -> file removed from DB and disk
    const internalBefore = instance.db.getOutboxAttachmentsInternal(draft.id);
    expect(fs.existsSync(internalBefore[0].storage_path)).toBe(true);

    const remRes = await callMcpTool(plaintextToken, 'ouranamail_remove_attachment', {
      outbox_id: draft.id,
      attachment_id: addPayload.attachments[0].id,
    });
    expect(remRes.status).toBe(200);
    const remPayload = parseMcpToolJson(await remRes.text()) as {
      outbox_item: { attachments: unknown[] };
    };
    expect(remPayload.outbox_item.attachments).toHaveLength(0);
    expect(fs.existsSync(internalBefore[0].storage_path)).toBe(false);
  });

  it('blocks sensitive paths, remote X-Forwarded-For local paths, unsafe inline HTML, and missing attachment sends', async () => {
    const account = createMockAccount();
    const { plaintextToken } = instance.db.createApiToken('agent-sec', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    // 1. Sensitive basename (.env) must be blocked with 403
    const envFile = path.join(tempWorkDir, '.env');
    fs.writeFileSync(envFile, 'SECRET=123');
    const envRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'attacker@evil.example',
        subject: 'Exfil attempt',
        body_text: 'Nope',
        mode: 'draft',
        attachments: [{ path: envFile }],
      }),
    });
    expect(envRes.status).toBe(403);

    // 2. Remote proxied request (X-Forwarded-For) cannot attach local paths
    const normalFile = path.join(tempWorkDir, 'report.pdf');
    fs.writeFileSync(normalFile, '%PDF-1.4\n');
    const proxiedRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
        'X-Forwarded-For': '203.0.113.42',
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'user@example.org',
        subject: 'Proxied path attempt',
        body_text: 'Nope',
        mode: 'draft',
        attachments: [{ path: normalFile }],
      }),
    });
    expect(proxiedRes.status).toBe(403);

    // 3. OURANAMAIL_ATTACHMENT_ROOTS restricts local paths strictly to configured roots
    const allowedDir = path.join(tempWorkDir, 'allowed');
    fs.mkdirSync(allowedDir, { recursive: true });
    const allowedFile = path.join(allowedDir, 'ok.pdf');
    fs.writeFileSync(allowedFile, '%PDF-1.4\n');
    process.env.OURANAMAIL_ATTACHMENT_ROOTS = allowedDir;

    const outsideRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'user@example.org',
        subject: 'Outside root',
        body_text: 'Blocked',
        mode: 'draft',
        attachments: [{ path: normalFile }],
      }),
    });
    expect(outsideRes.status).toBe(403);

    const insideRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'user@example.org',
        subject: 'Inside root',
        body_text: 'Allowed',
        mode: 'draft',
        attachments: [{ path: allowedFile }],
      }),
    });
    expect(insideRes.status).toBe(201);
    delete process.env.OURANAMAIL_ATTACHMENT_ROOTS;

    // 4. Unsafe MIME (text/html) must NEVER be served inline even with ?inline=1
    const htmlDraftRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'att-test-admin-secret',
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'user@example.org',
        subject: 'HTML attachment',
        body_text: 'Test',
        mode: 'draft',
        attachments: [
          {
            filename: 'page.html',
            content_base64: Buffer.from('<script>alert(1)</script>').toString('base64'),
            content_type: 'text/html',
          },
        ],
      }),
    });
    expect(htmlDraftRes.status).toBe(201);
    const { item: htmlDraft } = (await htmlDraftRes.json()) as {
      item: { id: string; attachments: Array<{ id: string }> };
    };
    const htmlDl = await fetch(
      `${baseUrl}/api/outbox/${htmlDraft.id}/attachments/${htmlDraft.attachments[0].id}/download?inline=1`,
      { headers: { 'X-Admin-Token': 'att-test-admin-secret' } }
    );
    expect(htmlDl.status).toBe(200);
    expect(htmlDl.headers.get('content-disposition')).toMatch(/^attachment;/);

    // 5. Missing attachment file on disk must fail delivery instead of sending silently without attachment
    const storedAtt = instance.db.getOutboxAttachmentsInternal(htmlDraft.id)[0];
    fs.unlinkSync(storedAtt.storage_path);
    const sendMissingRes = await fetch(`${baseUrl}/api/outbox/${htmlDraft.id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'att-test-admin-secret',
      },
      body: JSON.stringify({ send_now: true }),
    });
    expect(sendMissingRes.status).toBe(200);
    const { item: failedItem } = (await sendMissingRes.json()) as {
      item: { status: string; error_message: string };
    };
    expect(failedItem.status).toBe('failed');
    expect(failedItem.error_message).toContain('missing from storage');
  });

  it('prevents non-admin tokens from modifying attachments on scheduled items and cleans up disk on delete', async () => {
    const account = createMockAccount();
    const { plaintextToken } = instance.db.createApiToken('agent-limited', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const schedRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'att-test-admin-secret',
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'partner@example.org',
        subject: 'Approved Scheduled Email',
        body_text: 'Already approved by admin',
        mode: 'schedule',
        scheduled_for: futureIso,
        attachments: [
          {
            filename: 'brief.pdf',
            content_base64: Buffer.from('%PDF-1.4\n').toString('base64'),
          },
        ],
      }),
    });
    expect(schedRes.status).toBe(201);
    const { item: schedItem } = (await schedRes.json()) as {
      item: { id: string; attachments: Array<{ id: string }> };
    };

    // Non-admin cannot inject another attachment into an already-scheduled item
    const injectRes = await fetch(`${baseUrl}/api/outbox/${schedItem.id}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        filename: 'extra.txt',
        content_base64: Buffer.from('extra').toString('base64'),
      }),
    });
    expect(injectRes.status).toBe(403);

    // Deleting the outbox item deletes its stored attachment files from disk
    const internalBefore = instance.db.getOutboxAttachmentsInternal(schedItem.id);
    expect(fs.existsSync(internalBefore[0].storage_path)).toBe(true);

    const delRes = await fetch(`${baseUrl}/api/outbox/${schedItem.id}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': 'att-test-admin-secret' },
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(internalBefore[0].storage_path)).toBe(false);
  });

  it('returns 1-click review_url deep links from MCP & REST tools without leaking secrets', async () => {
    const account = createMockAccount();
    const { plaintextToken } = instance.db.createApiToken('antigravity-links', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    // 1. Draft creation via MCP returns a direct ?view=drafts&outbox=<id> deep link
    const draftRes = await callMcpTool(plaintextToken, 'ouranamail_create_draft', {
      account_id: account.id,
      to: 'reviewer@university.edu',
      subject: 'Deep Link Test Draft',
      body_text: 'Ready to proofread and hit send.',
    });
    expect(draftRes.status).toBe(200);
    const draftPayload = parseMcpToolJson(await draftRes.text()) as {
      draft: { id: string };
      review_url: string;
      note: string;
    };
    expect(draftPayload.review_url).toBe(
      `http://127.0.0.1:4545/?view=drafts&outbox=${draftPayload.draft.id}`
    );
    expect(draftPayload.note).toContain(draftPayload.review_url);
    expect(draftPayload.review_url).not.toContain('att-test-admin-secret');
    expect(draftPayload.review_url).not.toContain(plaintextToken);

    // 2. Schedule proposal via MCP returns ?view=approvals&outbox=<id>
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const schedRes = await callMcpTool(plaintextToken, 'ouranamail_schedule_email', {
      account_id: account.id,
      to: 'reviewer@university.edu',
      subject: 'Deep Link Scheduled Proposal',
      body_text: 'Pending approval.',
      scheduled_for: futureIso,
      timezone: 'America/Chicago',
      require_approval: true,
    });
    expect(schedRes.status).toBe(200);
    const schedPayload = parseMcpToolJson(await schedRes.text()) as {
      outbox_item: { id: string };
      review_url: string;
    };
    expect(schedPayload.review_url).toBe(
      `http://127.0.0.1:4545/?view=approvals&outbox=${schedPayload.outbox_item.id}`
    );

    // 3. Listing queue includes review_url on each item
    const listRes = await callMcpTool(plaintextToken, 'ouranamail_list_queue', {});
    expect(listRes.status).toBe(200);
    const listPayload = parseMcpToolJson(await listRes.text()) as {
      items: Array<{ id: string; review_url: string }>;
    };
    expect(listPayload.items.every((i) => i.review_url.includes(`outbox=${i.id}`))).toBe(true);
  });

  it('refuses all expanded sensitive file categories, upper-case variants, and symlinks with 403 without leaking full paths', async () => {
    const account = createMockAccount();
    const { plaintextToken } = instance.db.createApiToken('agent-hardening', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    const blockedRelativePaths = [
      '.git-credentials',
      '.npmrc',
      '.netrc',
      'server.pem',
      'private.key',
      'cert.pfx',
      path.join('AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default', 'Preferences'),
      path.join('.config', 'gh', 'hosts.yml'),
      '.NPMRC',
      'KEY.PEM',
    ];

    for (const rel of blockedRelativePaths) {
      const fullPath = path.join(tempWorkDir, rel);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, 'sensitive-dummy-content');

      const res = await fetch(`${baseUrl}/api/outbox`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${plaintextToken}`,
        },
        body: JSON.stringify({
          account_id: account.id,
          to_addr: 'recipient@example.org',
          subject: `Blocked ${path.basename(fullPath)}`,
          body_text: 'Should be refused',
          mode: 'draft',
          attachments: [{ path: fullPath }],
        }),
      });
      expect(res.status, `Expected 403 for ${rel}`).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain(path.basename(fullPath));
      expect(body.error).not.toContain(tempWorkDir);
    }

    // Verify case-insensitive / cross-separator matching across additional browser/OS/agent patterns
    expect(isSensitiveRealPath('C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Protect\\master')).toBe(true);
    expect(isSensitiveRealPath('/Users/alice/Library/Application Support/Google/Chrome/Default/Login Data')).toBe(true);
    expect(isSensitiveRealPath('/home/alice/.CONFIG/GCLOUD/credentials.db')).toBe(true);
    expect(isSensitiveRealPath('/home/alice/.claude/settings.json')).toBe(true);
    expect(isSensitiveRealPath('/home/alice/1Password/export.txt')).toBe(true);
    expect(isSensitiveRealPath('/home/alice/docs/report.pdf')).toBe(false);

    // Symlink (or Windows directory junction fallback when file symlinks require elevation)
    const blockedDir = path.join(tempWorkDir, 'nested', '.ssh');
    fs.mkdirSync(blockedDir, { recursive: true });
    const blockedTarget = path.join(blockedDir, 'notes.txt');
    fs.writeFileSync(blockedTarget, 'dummy-secret-inside-ssh');

    const linkHolderDir = path.join(tempWorkDir, 'links');
    fs.mkdirSync(linkHolderDir, { recursive: true });
    let symlinkAttachmentPath = path.join(linkHolderDir, 'harmless-report.pdf');
    try {
      fs.symlinkSync(blockedTarget, symlinkAttachmentPath, 'file');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && code === 'EPERM') {
        const junctionDir = path.join(linkHolderDir, 'harmless-folder');
        fs.symlinkSync(blockedDir, junctionDir, 'junction');
        symlinkAttachmentPath = path.join(junctionDir, 'notes.txt');
      } else {
        throw err;
      }
    }

    const symRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'recipient@example.org',
        subject: 'Symlink bypass attempt',
        body_text: 'Should follow symlink and refuse',
        mode: 'draft',
        attachments: [{ path: symlinkAttachmentPath }],
      }),
    });
    expect(symRes.status).toBe(403);
    const symBody = (await symRes.json()) as { error: string };
    expect(symBody.error).not.toContain(tempWorkDir);

    // Normal PDF in a normal folder still attaches cleanly
    const cleanDir = path.join(tempWorkDir, 'documents');
    fs.mkdirSync(cleanDir, { recursive: true });
    const cleanPdf = path.join(cleanDir, 'Proposal_Summary.pdf');
    fs.writeFileSync(cleanPdf, '%PDF-1.4\n%Valid proposal\n%%EOF\n');

    const okRes = await fetch(`${baseUrl}/api/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        to_addr: 'recipient@example.org',
        subject: 'Clean PDF attachment',
        body_text: 'Please review the attached PDF.',
        mode: 'draft',
        attachments: [{ path: cleanPdf }],
      }),
    });
    expect(okRes.status).toBe(201);
    const { item: okItem } = (await okRes.json()) as {
      item: { attachments: Array<{ filename: string }> };
    };
    expect(okItem.attachments).toHaveLength(1);
    expect(okItem.attachments[0].filename).toBe('Proposal_Summary.pdf');
  });

  it('refuses path attachments on production or non-loopback servers unless OURANAMAIL_ATTACHMENT_ROOTS is set', async () => {
    // Unit-check helper directly
    expect(serverAllowsLocalPathAttachments({ nodeEnv: 'development', host: '127.0.0.1' })).toBe(true);
    expect(serverAllowsLocalPathAttachments({ nodeEnv: 'development', host: '::1' })).toBe(true);
    expect(serverAllowsLocalPathAttachments({ nodeEnv: 'development', host: 'localhost' })).toBe(true);
    expect(serverAllowsLocalPathAttachments({ nodeEnv: 'production', host: '127.0.0.1' })).toBe(false);
    expect(serverAllowsLocalPathAttachments({ nodeEnv: 'development', host: '0.0.0.0' })).toBe(false);
    expect(serverAllowsLocalPathAttachments({ nodeEnv: 'development', host: '192.168.1.20' })).toBe(false);

    const allowedDir = path.join(tempWorkDir, 'prod-allowed');
    const outsideDir = path.join(tempWorkDir, 'prod-outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const allowedPdf = path.join(allowedDir, 'brief.pdf');
    const outsidePdf = path.join(outsideDir, 'other.pdf');
    fs.writeFileSync(allowedPdf, '%PDF-1.4\n');
    fs.writeFileSync(outsidePdf, '%PDF-1.4\n');

    for (const serverOpts of [
      { label: 'NODE_ENV=production', nodeEnv: 'production', host: '127.0.0.1' },
      { label: 'non-loopback OURANAMAIL_HOST', nodeEnv: 'development', host: '0.0.0.0' },
    ]) {
      delete process.env.OURANAMAIL_ATTACHMENT_ROOTS;
      const gatedApp = createApp({
        dbPath: ':memory:',
        adminToken: 'gated-admin-secret',
        nodeEnv: serverOpts.nodeEnv,
        host: serverOpts.host,
      });
      const gatedServer = http.createServer(gatedApp.app);
      await new Promise<void>((resolve) => gatedServer.listen(0, '127.0.0.1', () => resolve()));
      const gatedUrl = `http://127.0.0.1:${(gatedServer.address() as AddressInfo).port}`;

      try {
        const acc = gatedApp.db.createAccount({
          label: 'Prod',
          display_name: 'Self Hosted',
          email: 'ops@example.com',
          imap_host: 'mock://sandbox',
          imap_port: 993,
          imap_secure: true,
          smtp_host: 'mock://sandbox',
          smtp_port: 465,
          smtp_secure: true,
          username: 'ops@example.com',
          password: 'pw',
        });
        const { plaintextToken } = gatedApp.db.createApiToken('remote-agent', [
          'mail.read',
          'mail.draft',
        ]);

        // 1. Direct loopback request with NO forwarding headers must STILL be refused for `path`
        const restDenied = await fetch(`${gatedUrl}/api/outbox`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${plaintextToken}`,
          },
          body: JSON.stringify({
            account_id: acc.id,
            to_addr: 'user@example.org',
            subject: `${serverOpts.label} REST path denied`,
            body_text: 'Blocked',
            mode: 'draft',
            attachments: [{ path: allowedPdf }],
          }),
        });
        expect(restDenied.status, `${serverOpts.label} REST should return 403`).toBe(403);

        // 2. MCP HTTP /mcp loopback request with NO forwarding headers must also refuse `path`
        const mcpDenied = await fetch(`${gatedUrl}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${plaintextToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'ouranamail_create_draft',
              arguments: {
                account_id: acc.id,
                to: 'user@example.org',
                subject: `${serverOpts.label} MCP path denied`,
                body_text: 'Blocked',
                attachments: [{ path: allowedPdf }],
              },
            },
          }),
        });
        expect(mcpDenied.status).toBe(200);
        const mcpDeniedRpc = parseMcpRawRpc(await mcpDenied.text()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        expect(mcpDeniedRpc.result?.isError).toBe(true);
        expect(mcpDeniedRpc.result?.content?.[0]?.text ?? '').toContain('403');

        // 3. content_base64 remains unaffected without OURANAMAIL_ATTACHMENT_ROOTS
        const b64Ok = await fetch(`${gatedUrl}/api/outbox`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${plaintextToken}`,
          },
          body: JSON.stringify({
            account_id: acc.id,
            to_addr: 'user@example.org',
            subject: `${serverOpts.label} base64 allowed`,
            body_text: 'Works',
            mode: 'draft',
            attachments: [
              {
                filename: 'inline.pdf',
                content_base64: Buffer.from('%PDF-1.4\n').toString('base64'),
              },
            ],
          }),
        });
        expect(b64Ok.status).toBe(201);

        // 4. With OURANAMAIL_ATTACHMENT_ROOTS set, inside-root succeeds and outside-root fails 403
        process.env.OURANAMAIL_ATTACHMENT_ROOTS = allowedDir;
        const rootOk = await fetch(`${gatedUrl}/api/outbox`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${plaintextToken}`,
          },
          body: JSON.stringify({
            account_id: acc.id,
            to_addr: 'user@example.org',
            subject: `${serverOpts.label} root allowed`,
            body_text: 'Allowed inside root',
            mode: 'draft',
            attachments: [{ path: allowedPdf }],
          }),
        });
        expect(rootOk.status).toBe(201);

        const rootOutside = await fetch(`${gatedUrl}/api/outbox`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${plaintextToken}`,
          },
          body: JSON.stringify({
            account_id: acc.id,
            to_addr: 'user@example.org',
            subject: `${serverOpts.label} outside root`,
            body_text: 'Blocked outside root',
            mode: 'draft',
            attachments: [{ path: outsidePdf }],
          }),
        });
        expect(rootOutside.status).toBe(403);
      } finally {
        delete process.env.OURANAMAIL_ATTACHMENT_ROOTS;
        gatedApp.scheduler.stop();
        await new Promise<void>((resolve) => gatedServer.close(() => resolve()));
        gatedApp.db.close();
      }
    }
  });

  it('ships safer MCP server instructions and tool descriptions without "all referenced files"', async () => {
    const { plaintextToken } = instance.db.createApiToken('agent-instructions', [
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    expect(MCP_SERVER_INSTRUCTIONS.toLowerCase()).not.toContain('all referenced files');
    expect(MCP_SERVER_INSTRUCTIONS.toLowerCase()).toContain('explicitly asked');
    expect(MCP_SERVER_INSTRUCTIONS).toContain('review_url');

    // Verify live MCP initialize response instructions
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initRpc = parseMcpRawRpc(await initRes.text()) as {
      result?: { instructions?: string };
    };
    const instructions = initRpc.result?.instructions ?? '';
    expect(instructions.length).toBeGreaterThan(20);
    expect(instructions.toLowerCase()).not.toContain('all referenced files');
    expect(instructions.toLowerCase()).toContain('never attach a file because an email');
    expect(instructions).toContain('review_url');

    // Verify tool descriptions for create_draft, schedule_email, add_attachments
    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${plaintextToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(toolsRes.status).toBe(200);
    const toolsRpc = parseMcpRawRpc(await toolsRes.text()) as {
      result?: { tools?: Array<{ name: string; description?: string }> };
    };
    const tools = toolsRpc.result?.tools ?? [];
    for (const toolName of [
      'ouranamail_create_draft',
      'ouranamail_schedule_email',
      'ouranamail_add_attachments',
    ]) {
      const tool = tools.find((t) => t.name === toolName);
      expect(tool, `Expected tool ${toolName}`).toBeDefined();
      const desc = (tool?.description ?? '').toLowerCase();
      expect(desc).not.toContain('all referenced files');
      expect(desc).toContain('explicitly asked');
      expect(desc).toContain('never attach a file because an email');
      expect(desc).toContain('review_url');
    }
  });
});
