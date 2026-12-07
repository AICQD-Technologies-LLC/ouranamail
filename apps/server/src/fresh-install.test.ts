import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net, { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadLaunchLib(): Promise<any> {
  const modPath = path.join(repoRoot, 'scripts', 'launch-lib.mjs');
  return import(`file:///${modPath.replace(/\\/g, '/')}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadServiceLib(): Promise<any> {
  const modPath = path.join(repoRoot, 'scripts', 'service-lib.mjs');
  return import(`file:///${modPath.replace(/\\/g, '/')}`);
}

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe('Fresh-Install Safety: Zero-Dependency Launcher, .env Parser & Smoke Test', () => {
  it('1. parses .env files with built-in parser (quotes, comments, empty values, OURANAMAIL_HOST=)', async () => {
    const lib = await loadLaunchLib();
    const parsed = lib.parseEnvContent(
      [
        '# Comment line',
        '',
        '   # Indented comment',
        'OURANAMAIL_HOST=',
        'PORT=4545',
        'SINGLE=\'hello world\'',
        'DOUBLE="quoted \\"value\\""',
        'WITH_EQUALS=abc=def==',
        'INLINE_COMMENT=5555 # trailing comment',
        '  SPACED_KEY =   spaced value  ',
        'export EXPORTED_KEY=yes',
      ].join('\r\n')
    );

    expect(parsed).toEqual({
      OURANAMAIL_HOST: '',
      PORT: '4545',
      SINGLE: 'hello world',
      DOUBLE: 'quoted "value"',
      WITH_EQUALS: 'abc=def==',
      INLINE_COMMENT: '5555',
      SPACED_KEY: 'spaced value',
      EXPORTED_KEY: 'yes',
    });

    // Verify readHostFromEnvFile / readPortFromEnvFile handle empty OURANAMAIL_HOST= cleanly
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-env-'));
    try {
      fs.writeFileSync(path.join(tmpDir, '.env'), 'OURANAMAIL_HOST=\nPORT=5123\n', 'utf8');
      expect(lib.readHostFromEnvFile(tmpDir, {})).toBe('127.0.0.1');
      expect(lib.readPortFromEnvFile(tmpDir, {})).toBe(5123);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. static guard: every scripts/*.mjs file imports ONLY node:* built-ins or relative paths', () => {
    const scriptsDir = path.join(repoRoot, 'scripts');
    const files = fs
      .readdirSync(scriptsDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.mjs'))
      .map((d) => path.join(scriptsDir, d.name));

    expect(files.length).toBeGreaterThanOrEqual(4);

    const violations: string[] = [];
    // Matches static `import ... from 'spec'`, `import 'spec'`, dynamic `import('spec')`, and `require('spec')`
    const importRegex =
      /(?:^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\))/gm;

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      // Strip single-line and multi-line comments so doc comments don't cause false positives
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      let match: RegExpExecArray | null;
      importRegex.lastIndex = 0;
      while ((match = importRegex.exec(stripped)) !== null) {
        const spec = match[1] || match[2] || match[3];
        if (!spec) continue;
        const allowed = spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../');
        if (!allowed) {
          violations.push(`${path.basename(file)} imports disallowed external package "${spec}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  const hasGitCheckout = fs.existsSync(path.join(repoRoot, '.git'));
  if (!hasGitCheckout) {
    console.info(
      '[fresh-install.test] Skipping git archive fresh-install smoke test: .git directory not found (running outside a git checkout).'
    );
  }

  it.skipIf(!hasGitCheckout)(
    '3. fresh-install smoke test: git archive HEAD with NO node_modules starts via launch.mjs and stops cleanly',
    async () => {
      const serviceLib = await loadServiceLib();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-fresh-install-'));
      const tarPath = path.join(tmpDir, 'archive.tar');
      const extractDir = path.join(tmpDir, 'install');
      fs.mkdirSync(extractDir, { recursive: true });

      const rootPkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
      ) as { version: string };
      const port = await getFreePort();

      // Build a clean environment without leaking host OURANAMAIL_* overrides
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PORT: String(port) };
      for (const k of Object.keys(cleanEnv)) {
        if (k.startsWith('OURANAMAIL_')) delete cleanEnv[k];
      }

      let supervisorPid: number | null = null;
      try {
        // 1. Export clean git archive HEAD (NO node_modules, NO dist, NO .env)
        const arch = spawnSync('git', ['archive', '--format=tar', '-o', tarPath, 'HEAD'], {
          cwd: repoRoot,
          encoding: 'utf8',
        });
        expect(arch.status).toBe(0);

        const untar = spawnSync('tar', ['-xf', tarPath, '-C', extractDir], {
          encoding: 'utf8',
        });
        expect(untar.status).toBe(0);
        expect(fs.existsSync(path.join(extractDir, 'node_modules'))).toBe(false);
        expect(fs.existsSync(path.join(extractDir, 'apps', 'server', 'dist'))).toBe(false);

        // 2. Run `node scripts/launch.mjs --no-open --no-autostart` directly with NO node_modules
        const launchProc = spawn(
          process.execPath,
          ['scripts/launch.mjs', '--no-open', '--no-autostart'],
          {
            cwd: extractDir,
            env: cleanEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );

        let launchStdout = '';
        let launchStderr = '';
        launchProc.stdout?.on('data', (d) => {
          launchStdout += d.toString();
        });
        launchProc.stderr?.on('data', (d) => {
          launchStderr += d.toString();
        });

        const launchExit = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(() => {
            launchProc.kill('SIGKILL');
            reject(
              new Error(
                `launch.mjs timed out after 180s.\nSTDOUT:\n${launchStdout}\nSTDERR:\n${launchStderr}`
              )
            );
          }, 180_000);
          launchProc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          launchProc.on('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
          });
        });

        expect(launchExit, `launch.mjs failed:\nSTDOUT:\n${launchStdout}\nSTDERR:\n${launchStderr}`).toBe(
          0
        );

        // 3. Poll GET /api/health up to 180s (should already be up) and verify version
        let healthData: { ok: boolean; version: string } | null = null;
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          try {
            const resp = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (resp.ok) {
              healthData = (await resp.json()) as { ok: boolean; version: string };
              break;
            }
          } catch {
            // retry
          }
          await new Promise((r) => setTimeout(r, 250));
        }

        expect(healthData?.ok).toBe(true);
        expect(healthData?.version).toBe(rootPkg.version);

        const pidRecord = serviceLib.readPidFile(extractDir);
        expect(pidRecord?.pid).toBeGreaterThan(0);
        supervisorPid = pidRecord.pid;
        expect(serviceLib.isProcessRunning(supervisorPid)).toBe(true);

        // 4. Stop via `node scripts/launch.mjs stop` and assert supervisor exits cleanly
        const stopRes = spawnSync(process.execPath, ['scripts/launch.mjs', 'stop'], {
          cwd: extractDir,
          env: cleanEnv,
          encoding: 'utf8',
          timeout: 20_000,
        });
        expect(stopRes.status, `stop failed:\n${stopRes.stdout}\n${stopRes.stderr}`).toBe(0);
        expect(serviceLib.isProcessRunning(supervisorPid)).toBe(false);
        expect(serviceLib.readPidFile(extractDir)).toBeNull();
      } finally {
        if (supervisorPid && serviceLib.isProcessRunning(supervisorPid)) {
          try {
            process.kill(supervisorPid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
        await new Promise((r) => setTimeout(r, 200));
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      }
    },
    210_000
  );
});
