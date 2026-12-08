import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp, AppInstance } from './app.js';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('OuranaMail v0.1.9 Secure Local Client Pairing', () => {
  let instance: AppInstance;
  let server: http.Server;
  let baseUrl: string;
  let prevMasterKey: string | undefined;

  const ADMIN_TOKEN = 'pairing-test-admin-secret-12345';

  beforeAll(() => {
    prevMasterKey = process.env.OURANAMAIL_MASTER_KEY;
    process.env.OURANAMAIL_MASTER_KEY = 'b'.repeat(64);
  });

  afterAll(() => {
    if (prevMasterKey === undefined) {
      delete process.env.OURANAMAIL_MASTER_KEY;
    } else {
      process.env.OURANAMAIL_MASTER_KEY = prevMasterKey;
    }
  });

  async function startInstance(opts?: Parameters<typeof createApp>[0]) {
    const inst = createApp({
      dbPath: ':memory:',
      adminToken: ADMIN_TOKEN,
      nodeEnv: 'development',
      host: '127.0.0.1',
      ...opts,
    });
    const srv = http.createServer(inst.app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address() as AddressInfo;
    return { inst, srv, url: `http://127.0.0.1:${addr.port}` };
  }

  beforeEach(async () => {
    const started = await startInstance();
    instance = started.inst;
    server = started.srv;
    baseUrl = started.url;
  });

  afterEach(async () => {
    instance.scheduler.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    instance.db.close();
  });

  it('reports version 0.1.9 from /api/health', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; name: string; version: string };
    expect(data.ok).toBe(true);
    expect(data.name).toBe('OuranaMail');
    expect(data.version).toBe('0.1.9');
  });

  it('completes full pairing flow with single token retrieval, audit logs, and revocation', async () => {
    const clientSecret = crypto.randomBytes(32).toString('hex');
    const secretHash = sha256Hex(clientSecret);

    // 1. Request pairing without auth over direct loopback
    const reqRes = await fetch(`${baseUrl}/api/pairing/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Ourana Desktop',
        requested_scopes: ['mail.read', 'mail.draft', 'mail.schedule'],
        client_secret_hash: secretHash,
      }),
    });
    expect(reqRes.status).toBe(201);
    const reqData = (await reqRes.json()) as {
      pairing_id: string;
      display_code: string;
      expires_at: string;
    };
    expect(reqData.pairing_id).toMatch(/^pair_/);
    expect(reqData.display_code).toMatch(/^[A-Z2-9]{6}$/);
    const expiresMs = Date.parse(reqData.expires_at);
    expect(expiresMs).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 5_000);

    // 2. Poll before approval -> pending
    const pollPending = await fetch(
      `${baseUrl}/api/pairing/${reqData.pairing_id}?secret=${encodeURIComponent(clientSecret)}`
    );
    expect(pollPending.status).toBe(200);
    const pendingBody = (await pollPending.json()) as { status: string };
    expect(pendingBody.status).toBe('pending');

    // 3. Pending list requires admin auth
    const unauthPending = await fetch(`${baseUrl}/api/pairing/pending`);
    expect(unauthPending.status).toBe(401);

    const adminPending = await fetch(`${baseUrl}/api/pairing/pending`, {
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    expect(adminPending.status).toBe(200);
    const pendingList = (await adminPending.json()) as {
      pairings: Array<{
        pairing_id: string;
        client_name: string;
        display_code: string;
        requested_scopes: string[];
      }>;
    };
    expect(pendingList.pairings).toHaveLength(1);
    expect(pendingList.pairings[0].client_name).toBe('Ourana Desktop');
    expect(pendingList.pairings[0].display_code).toBe(reqData.display_code);
    expect(pendingList.pairings[0].requested_scopes).toEqual([
      'mail.read',
      'mail.draft',
      'mail.schedule',
    ]);

    // 4. Approve as admin
    const approveRes = await fetch(`${baseUrl}/api/pairing/${reqData.pairing_id}/approve`, {
      method: 'POST',
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    expect(approveRes.status).toBe(200);
    const approveData = (await approveRes.json()) as {
      ok: boolean;
      token: { id: string; name: string; scopes: string[] };
    };
    expect(approveData.ok).toBe(true);
    expect(approveData.token.name).toBe('Ourana Desktop');
    expect(approveData.token.scopes).toEqual(['mail.read', 'mail.draft', 'mail.schedule']);

    // 5. Wrong secret fails with 401 and does NOT consume the pairing
    const wrongRes = await fetch(
      `${baseUrl}/api/pairing/${reqData.pairing_id}?secret=wrong-secret-value`
    );
    expect(wrongRes.status).toBe(401);

    const missingSecretRes = await fetch(`${baseUrl}/api/pairing/${reqData.pairing_id}`);
    expect(missingSecretRes.status).toBe(401);

    // 6. Correct secret retrieves newly minted token EXACTLY ONCE
    const firstGet = await fetch(
      `${baseUrl}/api/pairing/${reqData.pairing_id}?secret=${encodeURIComponent(clientSecret)}`
    );
    expect(firstGet.status).toBe(200);
    const issued = (await firstGet.json()) as {
      status: string;
      token: string;
      token_id: string;
      client_name: string;
      scopes: string[];
    };
    expect(issued.status).toBe('approved');
    expect(issued.token).toMatch(/^om_live_/);
    expect(issued.token_id).toBe(approveData.token.id);
    expect(issued.client_name).toBe('Ourana Desktop');
    expect(issued.scopes).toEqual(['mail.read', 'mail.draft', 'mail.schedule']);

    // Second retrieval MUST return 410 Gone
    const secondGet = await fetch(
      `${baseUrl}/api/pairing/${reqData.pairing_id}?secret=${encodeURIComponent(clientSecret)}`
    );
    expect(secondGet.status).toBe(410);

    // 7. Paired token works on mail.read endpoints, cannot approve/send or access admin endpoints
    const accRes = await fetch(`${baseUrl}/api/accounts`, {
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    expect(accRes.status).toBe(200);

    const nonAdminPending = await fetch(`${baseUrl}/api/pairing/pending`, {
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    expect(nonAdminPending.status).toBe(403);

    // 8. Paired token appears in /api/tokens labelled with client_name and can be revoked
    const tokensRes = await fetch(`${baseUrl}/api/tokens`, {
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    expect(tokensRes.status).toBe(200);
    const tokensJson = (await tokensRes.json()) as {
      tokens: Array<{ id: string; name: string; revoked_at: string | null }>;
    };
    const match = tokensJson.tokens.find((t) => t.id === issued.token_id);
    expect(match).toBeDefined();
    expect(match?.name).toBe('Ourana Desktop');
    expect(match?.revoked_at).toBeNull();

    const revokeRes = await fetch(`${baseUrl}/api/tokens/${issued.token_id}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await fetch(`${baseUrl}/api/accounts`, {
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    expect(afterRevoke.status).toBe(401);

    // 9. Audit log contains request, approve, token_issued, and revoke
    const auditRes = await fetch(`${baseUrl}/api/audit?limit=50`, {
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    const auditJson = (await auditRes.json()) as { logs: Array<{ action: string }> };
    const actions = auditJson.logs.map((l) => l.action);
    expect(actions).toContain('pairing.request');
    expect(actions).toContain('pairing.approve');
    expect(actions).toContain('pairing.token_issued');
    expect(actions).toContain('token.revoke');
  });

  it('rejects mail.send and any admin or unknown scopes', async () => {
    const hash = sha256Hex('secret-1');
    for (const badScopes of [
      ['mail.read', 'mail.send'],
      ['mail.send'],
      ['admin'],
      ['mail.admin'],
      ['*'],
      ['mail.read', 'system.admin'],
    ]) {
      const res = await fetch(`${baseUrl}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Bad Client',
          requested_scopes: badScopes,
          client_secret_hash: hash,
        }),
      });
      expect(res.status).toBe(403);
    }

    // Empty scopes fails validation (400)
    const emptyRes = await fetch(`${baseUrl}/api/pairing/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Empty Client',
        requested_scopes: [],
        client_secret_hash: hash,
      }),
    });
    expect(emptyRes.status).toBe(400);
  });

  it('enforces direct loopback-only gating (rejects production, non-loopback host, and proxied requests)', async () => {
    const secret = 'loopback-secret';
    const hash = sha256Hex(secret);

    // Proxied request with X-Forwarded-For rejected on local dev server
    const proxiedRes = await fetch(`${baseUrl}/api/pairing/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.10',
      },
      body: JSON.stringify({
        client_name: 'Proxied Client',
        requested_scopes: ['mail.read'],
        client_secret_hash: hash,
      }),
    });
    expect(proxiedRes.status).toBe(403);

    // Create a valid pairing first, then verify proxied GET is also rejected
    const created = (await (
      await fetch(`${baseUrl}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Local Client',
          requested_scopes: ['mail.read'],
          client_secret_hash: hash,
        }),
      })
    ).json()) as { pairing_id: string };

    const proxiedGet = await fetch(
      `${baseUrl}/api/pairing/${created.pairing_id}?secret=${encodeURIComponent(secret)}`,
      { headers: { Forwarded: 'for=198.51.100.7' } }
    );
    expect(proxiedGet.status).toBe(403);

    // Production server refuses pairing requests even from loopback
    const prod = await startInstance({ nodeEnv: 'production', host: '127.0.0.1' });
    try {
      const prodRes = await fetch(`${prod.url}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Prod Client',
          requested_scopes: ['mail.read'],
          client_secret_hash: hash,
        }),
      });
      expect(prodRes.status).toBe(403);
    } finally {
      prod.inst.scheduler.stop();
      await new Promise<void>((resolve) => prod.srv.close(() => resolve()));
      prod.inst.db.close();
    }

    // Non-loopback bind host (e.g. 0.0.0.0) refuses pairing requests
    const nonLoopback = await startInstance({ nodeEnv: 'development', host: '0.0.0.0' });
    try {
      const res = await fetch(`${nonLoopback.url}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Docker Client',
          requested_scopes: ['mail.read'],
          client_secret_hash: hash,
        }),
      });
      expect(res.status).toBe(403);
    } finally {
      nonLoopback.inst.scheduler.stop();
      await new Promise<void>((resolve) => nonLoopback.srv.close(() => resolve()));
      nonLoopback.inst.db.close();
    }
  });

  it('returns 410 after denial and logs pairing.deny', async () => {
    const secret = 'deny-secret-123';
    const createRes = await fetch(`${baseUrl}/api/pairing/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Untrusted Client',
        requested_scopes: ['mail.read'],
        client_secret_hash: sha256Hex(secret),
      }),
    });
    const { pairing_id } = (await createRes.json()) as { pairing_id: string };

    const denyRes = await fetch(`${baseUrl}/api/pairing/${pairing_id}/deny`, {
      method: 'POST',
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    expect(denyRes.status).toBe(200);

    const pollRes = await fetch(
      `${baseUrl}/api/pairing/${pairing_id}?secret=${encodeURIComponent(secret)}`
    );
    expect(pollRes.status).toBe(410);

    const auditLogs = instance.db.listAuditLogs(20);
    expect(auditLogs.some((l) => l.action === 'pairing.deny' && l.target_id === pairing_id)).toBe(
      true
    );
  });

  it('returns 410 after pairing expiry (both GET and approve)', async () => {
    const shortLived = await startInstance({ pairing: { ttlMs: 40 } });
    try {
      const secret = 'expire-secret';
      const createRes = await fetch(`${shortLived.url}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Short-Lived Client',
          requested_scopes: ['mail.read'],
          client_secret_hash: sha256Hex(secret),
        }),
      });
      expect(createRes.status).toBe(201);
      const { pairing_id } = (await createRes.json()) as { pairing_id: string };

      await new Promise((r) => setTimeout(r, 70));

      const pollExpired = await fetch(
        `${shortLived.url}/api/pairing/${pairing_id}?secret=${encodeURIComponent(secret)}`
      );
      expect(pollExpired.status).toBe(410);

      const approveExpired = await fetch(`${shortLived.url}/api/pairing/${pairing_id}/approve`, {
        method: 'POST',
        headers: { 'X-Admin-Token': ADMIN_TOKEN },
      });
      expect(approveExpired.status).toBe(410);
    } finally {
      shortLived.inst.scheduler.stop();
      await new Promise<void>((resolve) => shortLived.srv.close(() => resolve()));
      shortLived.inst.db.close();
    }
  });

  it('enforces max 3 pending pairings at once and request rate limiting', async () => {
    const hash = sha256Hex('pending-cap-secret');
    const createdIds: string[] = [];

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${baseUrl}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: `Client ${i + 1}`,
          requested_scopes: ['mail.read'],
          client_secret_hash: hash,
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { pairing_id: string };
      createdIds.push(body.pairing_id);
    }

    // 4th concurrent pending pairing must be rejected with 429
    const fourth = await fetch(`${baseUrl}/api/pairing/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Client 4',
        requested_scopes: ['mail.read'],
        client_secret_hash: hash,
      }),
    });
    expect(fourth.status).toBe(429);

    // Denying one frees a slot
    await fetch(`${baseUrl}/api/pairing/${createdIds[0]}/deny`, {
      method: 'POST',
      headers: { 'X-Admin-Token': ADMIN_TOKEN },
    });
    const fifth = await fetch(`${baseUrl}/api/pairing/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Client 5',
        requested_scopes: ['mail.read'],
        client_secret_hash: hash,
      }),
    });
    expect(fifth.status).toBe(201);

    // Dedicated rate-limit check
    const limited = await startInstance({
      pairing: { rateLimitMax: 2, rateLimitWindowMs: 60_000, maxPending: 10 },
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${limited.url}/api/pairing/request`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: `RL ${i}`,
            requested_scopes: ['mail.read'],
            client_secret_hash: hash,
          }),
        });
        expect(res.status).toBe(201);
      }
      const blocked = await fetch(`${limited.url}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'RL 3',
          requested_scopes: ['mail.read'],
          client_secret_hash: hash,
        }),
      });
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBeTruthy();
    } finally {
      limited.inst.scheduler.stop();
      await new Promise<void>((resolve) => limited.srv.close(() => resolve()));
      limited.inst.db.close();
    }
  });

  it('auto-revokes unretrieved tokens when an approved pairing expires and rate-limits pairing polls', async () => {
    const shortApproved = await startInstance({
      pairing: { ttlMs: 80, pollRateLimitMax: 3, pollRateLimitWindowMs: 60_000 },
    });
    try {
      const secret = 'approved-expire-secret';
      const createRes = await fetch(`${shortApproved.url}/api/pairing/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Abandoned Client',
          requested_scopes: ['mail.read'],
          client_secret_hash: sha256Hex(secret),
        }),
      });
      expect(createRes.status).toBe(201);
      const { pairing_id } = (await createRes.json()) as { pairing_id: string };

      const approveRes = await fetch(`${shortApproved.url}/api/pairing/${pairing_id}/approve`, {
        method: 'POST',
        headers: { 'X-Admin-Token': ADMIN_TOKEN },
      });
      expect(approveRes.status).toBe(200);
      const approvedBody = (await approveRes.json()) as { token: { id: string } };
      const mintedTokenId = approvedBody.token.id;

      // Wait until the approved pairing TTL expires without polling it
      await new Promise((r) => setTimeout(r, 120));

      const expiredPoll = await fetch(
        `${shortApproved.url}/api/pairing/${pairing_id}?secret=${encodeURIComponent(secret)}`
      );
      expect(expiredPoll.status).toBe(410);

      // The orphaned minted token MUST be automatically revoked
      const tokens = shortApproved.inst.db.listApiTokens();
      const targetToken = tokens.find((t) => t.id === mintedTokenId);
      expect(targetToken).toBeDefined();
      expect(targetToken!.revoked_at).toBeTruthy();

      const auditLogs = shortApproved.inst.db.listAuditLogs(20);
      expect(
        auditLogs.some(
          (l) => l.action === 'token.revoke' && l.target_id === mintedTokenId
        )
      ).toBe(true);

      // Additional polls hit the poll rate limit (limit is 3; 1 used above + 2 more -> 4th is 429)
      await fetch(`${shortApproved.url}/api/pairing/${pairing_id}?secret=wrong-secret-1`);
      await fetch(`${shortApproved.url}/api/pairing/${pairing_id}?secret=wrong-secret-2`);
      const rateLimitedPoll = await fetch(
        `${shortApproved.url}/api/pairing/${pairing_id}?secret=${encodeURIComponent(secret)}`
      );
      expect(rateLimitedPoll.status).toBe(429);
      expect(rateLimitedPoll.headers.get('retry-after')).toBeTruthy();

      const auditAfterWrongSecret = shortApproved.inst.db.listAuditLogs(20);
      expect(
        auditAfterWrongSecret.some(
          (l) => l.action === 'pairing.secret_invalid' && l.target_id === pairing_id
        )
      ).toBe(true);
    } finally {
      shortApproved.inst.scheduler.stop();
      await new Promise<void>((resolve) => shortApproved.srv.close(() => resolve()));
      shortApproved.inst.db.close();
    }
  });
});
