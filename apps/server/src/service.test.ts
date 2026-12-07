import { beforeAll, describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function withServer<T>(
  app: http.RequestListener,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadServiceLib(): Promise<any> {
  const modPath = path.join(repoRoot, 'scripts', 'service-lib.mjs');
  return import(`file:///${modPath.replace(/\\/g, '/')}`);
}

describe('v0.1.4 Background Supervisor, Safe Stop, Unicode VBS, Log Rotation & Auto-Start', () => {
  beforeAll(() => {
    const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');
    if (!fs.existsSync(serverDist)) {
      const serverRoot = path.join(repoRoot, 'apps', 'server');
      const isWin = process.platform === 'win32';
      const res = isWin
        ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', 'run', 'build'], {
            cwd: serverRoot,
            encoding: 'utf8',
          })
        : spawnSync('npm', ['run', 'build'], { cwd: serverRoot, encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(
          `Failed to build @ouranamail/server before running supervisor tests: ${res.stderr || res.stdout}`
        );
      }
    }
  }, 30_000);
  it('1a. computes crash-recovery backoff (2s, 5s, 15s, 60s, 60s) and resets after 10 min uptime', async () => {
    const lib = await loadServiceLib();
    expect(lib.getNextRestartDelayMs(0, 1000)).toEqual({ delayMs: 2_000, nextAttempt: 1 });
    expect(lib.getNextRestartDelayMs(1, 1000)).toEqual({ delayMs: 5_000, nextAttempt: 2 });
    expect(lib.getNextRestartDelayMs(2, 1000)).toEqual({ delayMs: 15_000, nextAttempt: 3 });
    expect(lib.getNextRestartDelayMs(3, 1000)).toEqual({ delayMs: 60_000, nextAttempt: 4 });
    expect(lib.getNextRestartDelayMs(4, 1000)).toEqual({ delayMs: 60_000, nextAttempt: 5 });
    // After 10 minutes (600,000 ms) of continuous uptime, backoff resets to 2s
    expect(lib.getNextRestartDelayMs(5, 10 * 60 * 1000)).toEqual({
      delayMs: 2_000,
      nextAttempt: 1,
    });
  });

  it('1b. supervisor restarts a crashing child and exits cleanly when child exits 0', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-sup-'));
    try {
      const counterFile = path.join(tmpDir, 'runs.txt');
      const targetScript = path.join(tmpDir, 'fake-server.mjs');
      fs.writeFileSync(
        targetScript,
        `import fs from 'node:fs';
const p = ${JSON.stringify(counterFile)};
const count = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) : 0;
const next = count + 1;
fs.writeFileSync(p, String(next));
console.log('fake-server run ' + next + ' nonce=' + process.env.OURANAMAIL_INSTANCE_NONCE);
process.exit(next === 1 ? 1 : 0);
`,
        'utf8'
      );

      const supervisorPath = path.join(repoRoot, 'scripts', 'supervisor.mjs');
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [supervisorPath], {
          cwd: tmpDir,
          env: {
            ...process.env,
            OURANAMAIL_REPO_ROOT: tmpDir,
            OURANAMAIL_SUPERVISOR_TARGET: targetScript,
            OURANAMAIL_SUPERVISOR_BACKOFF_MS: '80,120',
            OURANAMAIL_INSTANCE_NONCE: 'test-nonce-1234',
          },
          stdio: 'ignore',
        });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code));
      });

      expect(exitCode).toBe(0);
      expect(fs.readFileSync(counterFile, 'utf8')).toBe('2');
      const logContent = fs.readFileSync(path.join(tmpDir, 'data', 'ouranamail.log'), 'utf8');
      expect(logContent).toContain('fake-server run 1 nonce=test-nonce-1234');
      expect(logContent).toContain('Restarting in 80ms');
      expect(logContent).toContain('fake-server run 2 nonce=test-nonce-1234');
      expect(logContent).toContain('exited cleanly with code 0');
      // PID file should be cleaned up on clean exit
      expect(fs.existsSync(path.join(tmpDir, 'data', '.ouranamail.pid'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2a. remembers auto-start declined decision in data/.autostart-declined', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-decline-'));
    try {
      expect(lib.isAutostartDeclined(tmpDir)).toBe(false);
      lib.markAutostartDeclined(tmpDir);
      expect(lib.isAutostartDeclined(tmpDir)).toBe(true);
      lib.clearAutostartDeclined(tmpDir);
      expect(lib.isAutostartDeclined(tmpDir)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2b. exposes admin-only GET/POST /api/system/autostart and logs audit entries', async () => {
    let installed = false;
    const { app, db } = createApp({
      dbPath: ':memory:',
      adminToken: 'admin-secret',
      system: {
        instanceNonce: 'nonce-abc',
        getAutostartStatus: () => ({
          available: true,
          installed,
          method: 'windows-startup-folder',
          name: 'OuranaMail.vbs',
          platform: 'win32',
        }),
        setAutostartEnabled: (enabled: boolean) => {
          installed = enabled;
          return {
            available: true,
            installed,
            method: 'windows-startup-folder',
            name: 'OuranaMail.vbs',
            platform: 'win32',
          };
        },
      },
    });

    const aiTok = db.createApiToken('ai-agent', ['mail.read', 'mail.draft']);

    await withServer(app, async (baseUrl) => {
      // Non-admin AI token must be denied (403)
      const deniedGet = await fetch(`${baseUrl}/api/system/autostart`, {
        headers: { Authorization: `Bearer ${aiTok.plaintextToken}` },
      });
      expect(deniedGet.status).toBe(403);

      const deniedPost = await fetch(`${baseUrl}/api/system/autostart`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aiTok.plaintextToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      });
      expect(deniedPost.status).toBe(403);

      // Admin GET + toggle ON + toggle OFF
      const initial = await fetch(`${baseUrl}/api/system/autostart`, {
        headers: { 'X-Admin-Token': 'admin-secret' },
      });
      expect(initial.status).toBe(200);
      expect(((await initial.json()) as { autostart: { installed: boolean } }).autostart.installed).toBe(
        false
      );

      const enableRes = await fetch(`${baseUrl}/api/system/autostart`, {
        method: 'POST',
        headers: { 'X-Admin-Token': 'admin-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      expect(enableRes.status).toBe(200);
      expect(
        ((await enableRes.json()) as { autostart: { installed: boolean } }).autostart.installed
      ).toBe(true);

      const disableRes = await fetch(`${baseUrl}/api/system/autostart`, {
        method: 'POST',
        headers: { 'X-Admin-Token': 'admin-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);
      expect(
        ((await disableRes.json()) as { autostart: { installed: boolean } }).autostart.installed
      ).toBe(false);
    });

    const actions = db.listAuditLogs(10).map((l) => l.action);
    expect(actions).toContain('system.autostart.enable');
    expect(actions).toContain('system.autostart.disable');
  });

  it('2c. returns { available: false } on GET /api/system/autostart when service-lib.mjs is missing (e.g. Docker)', async () => {
    const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-docker-'));
    try {
      const { app } = createApp({
        dbPath: ':memory:',
        adminToken: 'admin-secret',
        system: {
          instanceNonce: 'nonce-docker',
          repoRoot: emptyRepo,
        },
      });

      await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/system/autostart`, {
          headers: { 'X-Admin-Token': 'admin-secret' },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { autostart: { available: boolean; installed: boolean } };
        expect(body.autostart.available).toBe(false);
        expect(body.autostart.installed).toBe(false);

        const postRes = await fetch(`${baseUrl}/api/system/autostart`, {
          method: 'POST',
          headers: { 'X-Admin-Token': 'admin-secret', 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        });
        expect(postRes.status).toBe(400);
      });
    } finally {
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }
  });

  it('3a. exposes admin-only GET /api/system/instance and POST /api/system/shutdown', async () => {
    let shutdownCalled = false;
    const { app, db } = createApp({
      dbPath: ':memory:',
      adminToken: 'admin-secret',
      system: {
        instanceNonce: 'nonce-xyz-999',
        supervised: true,
        onShutdown: () => {
          shutdownCalled = true;
        },
      },
    });
    const aiTok = db.createApiToken('ai-agent', ['mail.read', 'mail.send']);

    await withServer(app, async (baseUrl) => {
      const deniedInst = await fetch(`${baseUrl}/api/system/instance`, {
        headers: { Authorization: `Bearer ${aiTok.plaintextToken}` },
      });
      expect(deniedInst.status).toBe(403);

      const deniedShut = await fetch(`${baseUrl}/api/system/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aiTok.plaintextToken}` },
      });
      expect(deniedShut.status).toBe(403);

      const instRes = await fetch(`${baseUrl}/api/system/instance`, {
        headers: { 'X-Admin-Token': 'admin-secret' },
      });
      expect(instRes.status).toBe(200);
      const instBody = (await instRes.json()) as {
        nonce: string;
        supervised: boolean;
        supervisor_pid: number | null;
      };
      expect(instBody.nonce).toBe('nonce-xyz-999');
      expect(instBody.supervised).toBe(true);
      expect(instBody.supervisor_pid).toBe(process.connected ? process.ppid : null);

      const shutRes = await fetch(`${baseUrl}/api/system/shutdown`, {
        method: 'POST',
        headers: { 'X-Admin-Token': 'admin-secret' },
      });
      expect(shutRes.status).toBe(200);
      const shutBody = (await shutRes.json()) as { ok: boolean; nonce: string };
      expect(shutBody.nonce).toBe('nonce-xyz-999');
      await new Promise((r) => setTimeout(r, 20));
      expect(shutdownCalled).toBe(true);
    });
  });

  it('3b. safe stop refuses to kill an unrelated process when PID file is stale / nonce does not match', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-safe-stop-'));
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    unrelated.unref();

    try {
      expect(unrelated.pid).toBeGreaterThan(0);
      expect(lib.isProcessRunning(unrelated.pid)).toBe(true);

      lib.writePidFile(tmpDir, {
        pid: unrelated.pid,
        port: 1, // unreachable port -> cannot confirm nonce
        host: '127.0.0.1',
        startedAt: new Date().toISOString(),
        nonce: 'stale-nonce-will-not-match',
      });

      const res = await lib.stopBackgroundProcess(tmpDir, {
        adminToken: 'dummy-token',
        timeoutMs: 600,
      });
      expect(res.stopped).toBe(false);
      expect(res.reason).toBe('unverified_pid');
      // CRITICAL: unrelated process MUST still be alive AND PID file must NOT be deleted while PID is alive!
      expect(lib.isProcessRunning(unrelated.pid)).toBe(true);
      expect(lib.readPidFile(tmpDir)?.pid).toBe(unrelated.pid);
    } finally {
      if (unrelated.pid && lib.isProcessRunning(unrelated.pid)) {
        try {
          process.kill(unrelated.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3b2. stops a supervisor cleanly via data/.stop-request even when dist/index.js crash-loops (process.exit(3))', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-crashloop-'));
    const distDir = path.join(tmpDir, 'apps', 'server', 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.js'), 'process.exit(3);\n', 'utf8');

    const supervisorPath = path.join(repoRoot, 'scripts', 'supervisor.mjs');
    const supervisor = spawn(process.execPath, [supervisorPath], {
      cwd: tmpDir,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        OURANAMAIL_REPO_ROOT: tmpDir,
        OURANAMAIL_SUPERVISOR_BACKOFF_MS: '100,100',
        OURANAMAIL_INSTANCE_NONCE: 'crashloop-nonce-77',
      },
    });
    supervisor.unref();

    try {
      expect(supervisor.pid).toBeGreaterThan(0);
      // Wait for supervisor to write PID file and experience at least one crash restart
      let pidRecord = null;
      for (let i = 0; i < 40; i += 1) {
        pidRecord = lib.readPidFile(tmpDir);
        const logPath = path.join(tmpDir, 'data', 'ouranamail.log');
        const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
        if (pidRecord?.pid === supervisor.pid && log.includes('code=3')) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(pidRecord?.pid).toBe(supervisor.pid);
      expect(lib.isProcessRunning(supervisor.pid)).toBe(true);

      const stopRes = await lib.stopBackgroundProcess(tmpDir, {
        appUrl: 'http://127.0.0.1:1', // server is crash-looping / unreachable
        adminToken: 'unused',
        timeoutMs: 10_000,
      });
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.pid).toBe(supervisor.pid);
      expect(lib.isProcessRunning(supervisor.pid)).toBe(false);
      expect(lib.readPidFile(tmpDir)).toBeNull();
      expect(fs.existsSync(path.join(tmpDir, 'data', '.stop-request'))).toBe(false);
    } finally {
      if (supervisor.pid && lib.isProcessRunning(supervisor.pid)) {
        try {
          process.kill(supervisor.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3b3. when supervisor is killed while server stays running and PID file points at an unrelated process, stop refuses to signal unrelated PID', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-sup-mismatch-'));
    const nonce = 'orphan-test-nonce-88';
    const token = 'orphan-admin-token';

    // Simulate a killed supervisor process whose PID is now dead
    const deadSupervisor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    deadSupervisor.unref();
    const deadSupervisorPid = deadSupervisor.pid!;
    process.kill(deadSupervisorPid, 'SIGKILL');
    for (let i = 0; i < 30; i += 1) {
      if (!lib.isProcessRunning(deadSupervisorPid)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(lib.isProcessRunning(deadSupervisorPid)).toBe(false);

    // Spawn an unrelated live process that the stale PID file points to
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    unrelated.unref();

    let serverShutdownCalled = false;
    const { app } = createApp({
      dbPath: ':memory:',
      adminToken: token,
      system: {
        instanceNonce: nonce,
        supervised: true,
        supervisorPid: deadSupervisorPid,
        onShutdown: () => {
          serverShutdownCalled = true;
        },
      },
    });

    try {
      await withServer(app, async (baseUrl) => {
        const port = Number(new URL(baseUrl).port);
        // Point the PID file at the unrelated process (with the live server's real port & nonce)
        lib.writePidFile(tmpDir, {
          pid: unrelated.pid,
          port,
          host: '127.0.0.1',
          startedAt: new Date().toISOString(),
          nonce,
        });

        const res = await lib.stopBackgroundProcess(tmpDir, {
          adminToken: token,
          timeoutMs: 2000,
        });
        expect(res.stopped).toBe(false);
        expect(res.reason).toBe('supervisor_pid_mismatch');
        expect(res.supervisorPid).toBe(deadSupervisorPid);
        expect(res.serverStopped).toBe(true);
        expect(res.message).toContain('supervisor_pid');
        await new Promise((r) => setTimeout(r, 20));
        expect(serverShutdownCalled).toBe(true);
        // CRITICAL: unrelated process MUST survive and PID file is not deleted while it is alive!
        expect(lib.isProcessRunning(unrelated.pid)).toBe(true);
        expect(lib.readPidFile(tmpDir)?.pid).toBe(unrelated.pid);
      });
    } finally {
      if (unrelated.pid && lib.isProcessRunning(unrelated.pid)) {
        try {
          process.kill(unrelated.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3c. safe stop gracefully shuts down a verified server via POST /api/system/shutdown', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-graceful-'));
    const portFile = path.join(tmpDir, 'port.txt');
    const serverScript = path.join(tmpDir, 'mock-instance.mjs');
    const nonce = 'verified-nonce-42';
    const token = 'test-admin-tok';

    fs.writeFileSync(
      serverScript,
      `import fs from 'node:fs';
import http from 'node:http';
const server = http.createServer((req, res) => {
  if (req.headers['x-admin-token'] !== ${JSON.stringify(token)}) {
    res.writeHead(401); res.end('{}'); return;
  }
  if (req.method === 'GET' && req.url === '/api/system/instance') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pid: process.pid, supervisor_pid: process.pid, nonce: ${JSON.stringify(nonce)} }));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/system/shutdown') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce: ${JSON.stringify(nonce)} }));
    setImmediate(() => server.close(() => process.exit(0)));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(${JSON.stringify(portFile)}, String(server.address().port));
});
`,
      'utf8'
    );

    const child = spawn(process.execPath, [serverScript], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();

    try {
      let port = 0;
      for (let i = 0; i < 40; i += 1) {
        if (fs.existsSync(portFile)) {
          port = Number(fs.readFileSync(portFile, 'utf8'));
          if (port > 0) break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(port).toBeGreaterThan(0);

      lib.writePidFile(tmpDir, {
        pid: child.pid,
        port,
        host: '127.0.0.1',
        startedAt: new Date().toISOString(),
        nonce,
      });

      const res = await lib.stopBackgroundProcess(tmpDir, {
        adminToken: token,
        timeoutMs: 4000,
      });
      expect(res.stopped).toBe(true);
      expect(res.graceful).toBe(true);
      expect(lib.isProcessRunning(child.pid)).toBe(false);
    } finally {
      if (child.pid && lib.isProcessRunning(child.pid)) {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3d. IPC orphan protection: SIGKILLing the supervisor causes the real server to exit within 5s', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-ipc-orphan-'));
    const port = await getFreePort();
    const token = 'ipc-orphan-admin-tok';
    const nonce = 'ipc-orphan-nonce-101';
    const masterKey = 'a'.repeat(64);
    const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');
    const supervisorPath = path.join(repoRoot, 'scripts', 'supervisor.mjs');

    const supervisor = spawn(process.execPath, [supervisorPath], {
      cwd: tmpDir,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        OURANAMAIL_REPO_ROOT: tmpDir,
        OURANAMAIL_SUPERVISOR_TARGET: serverDist,
        OURANAMAIL_DB_PATH: path.join(tmpDir, 'data', 'ouranamail.db'),
        OURANAMAIL_MASTER_KEY: masterKey,
        OURANAMAIL_ADMIN_TOKEN: token,
        OURANAMAIL_INSTANCE_NONCE: nonce,
        OURANAMAIL_HOST: '127.0.0.1',
        PORT: String(port),
      },
    });
    supervisor.unref();

    let serverPid = 0;
    try {
      let instance: { pid: number; supervisor_pid: number | null; nonce: string } | null = null;
      for (let i = 0; i < 60; i += 1) {
        instance = await lib.fetchInstanceInfo(`http://127.0.0.1:${port}`, token);
        if (instance && instance.nonce === nonce) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(instance).not.toBeNull();
      expect(instance!.supervisor_pid).toBe(supervisor.pid);
      serverPid = instance!.pid;
      expect(lib.isProcessRunning(serverPid)).toBe(true);

      // SIGKILL the supervisor -> IPC disconnects -> real server must exit within 5s
      process.kill(supervisor.pid!, 'SIGKILL');
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (!lib.isProcessRunning(supervisor.pid) && !lib.isProcessRunning(serverPid)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(lib.isProcessRunning(supervisor.pid)).toBe(false);
      expect(lib.isProcessRunning(serverPid)).toBe(false);
    } finally {
      for (const p of [supervisor.pid, serverPid]) {
        if (p && lib.isProcessRunning(p)) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }, 15_000);

  it('3e. non-supervisor parent (no IPC channel) spawning the server reports supervisor_pid=null and stop does NOT signal it', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-no-ipc-'));
    const port = await getFreePort();
    const token = 'no-ipc-admin-tok';
    const nonce = 'no-ipc-nonce-202';
    const masterKey = 'b'.repeat(64);
    const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');
    const parentScript = path.join(tmpDir, 'non-supervisor-parent.mjs');

    fs.writeFileSync(
      parentScript,
      `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, [${JSON.stringify(serverDist)}], {
  cwd: ${JSON.stringify(tmpDir)},
  stdio: 'ignore', // NO IPC channel!
  windowsHide: true,
  env: {
    ...process.env,
    OURANAMAIL_SUPERVISED: '1',
    OURANAMAIL_BACKGROUND: '1',
    OURANAMAIL_DB_PATH: ${JSON.stringify(path.join(tmpDir, 'data', 'ouranamail.db'))},
    OURANAMAIL_MASTER_KEY: ${JSON.stringify(masterKey)},
    OURANAMAIL_ADMIN_TOKEN: ${JSON.stringify(token)},
    OURANAMAIL_INSTANCE_NONCE: ${JSON.stringify(nonce)},
    OURANAMAIL_HOST: '127.0.0.1',
    PORT: ${JSON.stringify(String(port))},
  },
});
setInterval(() => {}, 1000);
process.on('exit', () => { try { child.kill('SIGKILL'); } catch {} });
`,
      'utf8'
    );

    const parent = spawn(process.execPath, [parentScript], {
      cwd: tmpDir,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    parent.unref();

    let serverPid = 0;
    try {
      let instance: { pid: number; supervisor_pid: number | null; nonce: string } | null = null;
      for (let i = 0; i < 60; i += 1) {
        instance = await lib.fetchInstanceInfo(`http://127.0.0.1:${port}`, token);
        if (instance && instance.nonce === nonce) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(instance).not.toBeNull();
      serverPid = instance!.pid;
      // Because there is NO IPC channel, process.connected is false -> supervisor_pid MUST be null
      expect(instance!.supervisor_pid).toBeNull();

      // Point PID file at the non-supervisor parent
      lib.writePidFile(tmpDir, {
        pid: parent.pid,
        port,
        host: '127.0.0.1',
        startedAt: new Date().toISOString(),
        nonce,
      });

      const res = await lib.stopBackgroundProcess(tmpDir, {
        adminToken: token,
        timeoutMs: 2000,
      });
      expect(res.stopped).toBe(false);
      expect(res.reason).toBe('supervisor_pid_mismatch');
      // CRITICAL: non-supervisor parent MUST NOT be signaled and MUST survive!
      expect(lib.isProcessRunning(parent.pid)).toBe(true);
    } finally {
      for (const p of [serverPid, parent.pid]) {
        if (p && lib.isProcessRunning(p)) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }, 15_000);

  it('4. writes Windows .vbs as UTF-16LE with BOM (FF FE), round-trips Unicode paths, and resolves node.exe from PATH', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-vbs-'));
    try {
      const unicodeRepo = 'C:\\Users\\张伟\\ouranamail';
      const vbsContent = lib.generateWindowsHiddenVbs({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        repoRoot: unicodeRepo,
      });
      const vbsFile = path.join(tmpDir, 'OuranaMail.vbs');
      lib.writeWindowsVbsFile(vbsFile, vbsContent);

      const raw = fs.readFileSync(vbsFile);
      expect(raw[0]).toBe(0xff);
      expect(raw[1]).toBe(0xfe);

      const roundTripped = lib.readWindowsVbsFile(vbsFile);
      expect(roundTripped).toBe(vbsContent);
      expect(roundTripped).toContain(unicodeRepo);
      expect(roundTripped).toContain('%PATH%');
      expect(roundTripped).toContain('fallbackNode = "C:\\Program Files\\nodejs\\node.exe"');
      expect(roundTripped).toContain(', 0, False');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. generates macOS launchd & Linux systemd units running --no-open --supervised and native restart commands', async () => {
    const lib = await loadServiceLib();
    const plist = lib.generateMacLaunchAgentPlist({
      nodePath: '/opt/homebrew/bin/node',
      repoRoot: '/Users/alex/R&D/ouranamail',
      logPath: '/Users/alex/R&D/ouranamail/data/ouranamail.log',
    });
    expect(plist).toContain('<string>com.aicqd.ouranamail</string>');
    expect(plist).toContain('/Users/alex/R&amp;D/ouranamail/scripts/launch.mjs');
    expect(plist).toContain('<string>--no-open</string>');
    expect(plist).toContain('<string>--supervised</string>');

    const unit = lib.generateLinuxSystemdUnit({
      nodePath: '/usr/bin/node',
      repoRoot: '/home/alex/ouranamail',
      logPath: '/home/alex/ouranamail/data/ouranamail.log',
    });
    expect(unit).toContain(
      'ExecStart="/usr/bin/node" "/home/alex/ouranamail/scripts/launch.mjs" --no-open --supervised'
    );
    expect(unit).toContain('Restart=on-failure');

    expect(lib.getServiceRestartCommand('darwin', 501)).toEqual({
      command: 'launchctl',
      args: ['kickstart', '-k', 'gui/501/com.aicqd.ouranamail'],
    });
    expect(lib.getServiceRestartCommand('linux')).toEqual({
      command: 'systemctl',
      args: ['--user', 'restart', 'ouranamail.service'],
    });
  });

  it('6. rotates logs at threshold keeping at most 3 old backups (.1..3)', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-logrot-'));
    try {
      const logPath = path.join(tmpDir, 'ouranamail.log');
      // Below threshold: no rotation
      fs.writeFileSync(logPath, 'small');
      expect(lib.rotateLogFile(logPath, { maxBytes: 50, maxFiles: 3 })).toBe(false);

      // Perform 4 rotations with distinct content
      for (let i = 1; i <= 4; i += 1) {
        fs.writeFileSync(logPath, `GEN-${i}-` + 'x'.repeat(60));
        expect(lib.rotateLogFile(logPath, { maxBytes: 50, maxFiles: 3 })).toBe(true);
      }

      expect(fs.existsSync(logPath)).toBe(false);
      expect(fs.readFileSync(`${logPath}.1`, 'utf8')).toContain('GEN-4-');
      expect(fs.readFileSync(`${logPath}.2`, 'utf8')).toContain('GEN-3-');
      expect(fs.readFileSync(`${logPath}.3`, 'utf8')).toContain('GEN-2-');
      expect(fs.existsSync(`${logPath}.4`)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('7. verifies installers, Windows autostart batch helpers, AccountModal M365 disable, and README guidance', () => {
    expect(fs.existsSync(path.join(repoRoot, 'enable-autostart-windows.bat'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'disable-autostart-windows.bat'))).toBe(true);

    const ps1 = fs.readFileSync(path.join(repoRoot, 'scripts', 'install.ps1'), 'utf8');
    expect(ps1).toContain('-NoAutostart');
    expect(ps1).toContain('service install');

    const sh = fs.readFileSync(path.join(repoRoot, 'scripts', 'install.sh'), 'utf8');
    expect(sh).toContain('--no-autostart');
    expect(sh).toContain('service install');

    const modal = fs.readFileSync(
      path.join(repoRoot, 'apps', 'web', 'src', 'components', 'AccountModal.tsx'),
      'utf8'
    );
    expect(modal).toContain('Not supported – requires OAuth');
    expect(modal).toContain('disabled: true');

    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    expect(readme).toContain(
      "OuranaMail can't send while the computer is asleep or off; due emails go out when it wakes. For 24/7 sending, run it on an always-on machine with Docker."
    );
  });
});
