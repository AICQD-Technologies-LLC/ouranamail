#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decideLaunchActions,
  readAdminTokenForBrowser,
  readHostFromEnvFile,
  readPortFromEnvFile,
  writeBuildStamp,
} from './launch-lib.mjs';
import {
  getLogFilePath,
  getOsServiceStatus,
  installOsService,
  isProcessRunning,
  parseLauncherArgs,
  readPidFile,
  removePidFile,
  stopBackgroundProcess,
  uninstallOsService,
  writePidFile,
} from './service-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const cli = parseLauncherArgs(process.argv.slice(2));

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(
      `[OuranaMail] Node.js >= 22.13.0 is required (detected v${process.versions.node}).`
    );
    console.error('Download Node.js 24 LTS from https://nodejs.org/');
    process.exit(1);
  }
}

function runNpmSync(npmArgs, label) {
  console.log(`[OuranaMail] ${label}...`);
  if (isWin) {
    // Invoke cmd.exe explicitly without shell:true to avoid Node DEP0190 warnings
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', npmCmd, ...npmArgs], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
  return spawnSync(npmCmd, npmArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}

function runNpmSyncOrExit(npmArgs, label) {
  const res = runNpmSync(npmArgs, label);
  if (res.status !== 0) {
    console.error(`[OuranaMail] Failed during: ${label}`);
    process.exit(res.status ?? 1);
  }
}

function probeHealth(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk.toString();
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve({ ok: false });
          return;
        }
        try {
          resolve({ ok: true, data: JSON.parse(body) });
        } catch {
          resolve({ ok: true, data: null });
        }
      });
    });
    req.on('error', () => resolve({ ok: false }));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve({ ok: false });
    });
  });
}

async function waitForServer(url, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const health = await probeHealth(`${url}/api/health`);
    if (health.ok) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

function getAppEndpoint() {
  const port = readPortFromEnvFile(repoRoot);
  const bindHost = readHostFromEnvFile(repoRoot);
  const browseHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost;
  return { port, bindHost, appUrl: `http://${browseHost}:${port}` };
}

function ensurePrepared() {
  const envPath = path.join(repoRoot, '.env');
  const envExamplePath = path.join(repoRoot, '.env.example');
  if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
    fs.copyFileSync(envExamplePath, envPath);
    console.log('[OuranaMail] Created .env from .env.example');
  }

  const plan = decideLaunchActions(repoRoot);

  if (plan.needsInstall) {
    const ciRes = runNpmSync(['ci'], 'Syncing dependencies (npm ci)');
    if (ciRes.status !== 0) {
      console.warn('[OuranaMail] npm ci failed; falling back to npm install...');
      runNpmSyncOrExit(['install'], 'Installing dependencies (npm install)');
    }
  }

  if (plan.needsBuild) {
    runNpmSyncOrExit(['run', 'build'], `Building OuranaMail (${plan.reasons.join(', ')})`);
  }

  if (plan.needsInstall || plan.needsBuild) {
    writeBuildStamp(repoRoot, plan.stamp);
  }

  return plan;
}

async function handleStatus() {
  const { appUrl } = getAppEndpoint();
  const pidRecord = readPidFile(repoRoot);
  const pidAlive = pidRecord ? isProcessRunning(pidRecord.pid) : false;
  if (pidRecord && !pidAlive) {
    removePidFile(repoRoot);
  }
  const health = await probeHealth(`${appUrl}/api/health`);
  const svc = getOsServiceStatus(repoRoot);

  if (health.ok) {
    const version = health.data?.version ? `v${health.data.version}` : '';
    const pidLabel = pidAlive ? `PID ${pidRecord.pid}` : 'external/manual process';
    console.log(`[OuranaMail] Status: RUNNING ${version} at ${appUrl} (${pidLabel})`);
  } else {
    console.log(`[OuranaMail] Status: STOPPED (${appUrl} not reachable)`);
  }
  console.log(
    `[OuranaMail] Auto-start on login: ${svc.installed ? `ENABLED (${svc.method})` : 'not installed (run: npm run service:install)'}`
  );
  console.log(`[OuranaMail] Log file: ${getLogFilePath(repoRoot)}`);
}

async function handleStop() {
  const { appUrl } = getAppEndpoint();
  const res = await stopBackgroundProcess(repoRoot);
  if (res.stopped) {
    console.log(`[OuranaMail] Stopped background server (PID ${res.pid}).`);
    return;
  }
  const health = await probeHealth(`${appUrl}/api/health`);
  if (health.ok) {
    console.log(
      `[OuranaMail] No managed PID file found, but an OuranaMail server is still responding at ${appUrl} (likely started manually in another terminal).`
    );
    return;
  }
  console.log('[OuranaMail] Server is not running.');
}

async function startServer({ foreground, noOpen }) {
  const plan = ensurePrepared();
  const { port, bindHost, appUrl } = getAppEndpoint();
  const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');

  const existingHealth = await probeHealth(`${appUrl}/api/health`);
  if (existingHealth.ok) {
    if (plan.needsInstall || plan.needsBuild) {
      const stopRes = await stopBackgroundProcess(repoRoot);
      if (stopRes.stopped) {
        console.log(`[OuranaMail] Restarting upgraded server (stopped old PID ${stopRes.pid})...`);
      } else {
        console.warn(
          `[OuranaMail] An existing server is running at ${appUrl} without a managed PID file. Stop it manually and relaunch to load the new build.`
        );
        return;
      }
    } else {
      console.log(`[OuranaMail] Already running in the background at ${appUrl}`);
      if (!noOpen) {
        const token = readAdminTokenForBrowser(repoRoot);
        const launchUrl = token ? `${appUrl}/#token=${encodeURIComponent(token)}` : appUrl;
        openBrowser(launchUrl);
      }
      return;
    }
  }

  if (foreground) {
    console.log(`[OuranaMail] Starting server in foreground at ${appUrl} ...`);
    const child = spawn(process.execPath, [serverDist], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: process.env,
    });

    const shutdown = () => {
      if (!child.killed) child.kill('SIGTERM');
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    child.on('exit', (code) => {
      process.exit(code ?? 0);
    });

    const ready = await waitForServer(appUrl);
    if (ready) {
      const token = readAdminTokenForBrowser(repoRoot);
      const launchUrl = token ? `${appUrl}/#token=${encodeURIComponent(token)}` : appUrl;
      console.log(`[OuranaMail] Ready at ${appUrl} (press Ctrl+C to stop)`);
      if (!noOpen) {
        openBrowser(launchUrl);
      }
    }
    return;
  }

  // Default: detached background daemon so closing this terminal never stops OuranaMail
  const logPath = getLogFilePath(repoRoot);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'a', 0o600);
  try {
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }

  console.log(`[OuranaMail] Starting background server at ${appUrl} ...`);
  const child = spawn(process.execPath, [serverDist], {
    cwd: repoRoot,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      OURANAMAIL_BACKGROUND: '1',
    },
  });
  fs.closeSync(logFd);

  if (!child.pid) {
    console.error('[OuranaMail] Failed to spawn background server process.');
    process.exit(1);
  }

  writePidFile(repoRoot, {
    pid: child.pid,
    port,
    host: bindHost,
    startedAt: new Date().toISOString(),
  });
  child.unref();

  const ready = await waitForServer(appUrl);
  if (!ready) {
    console.error(`[OuranaMail] Server did not become ready within 20s. Check logs: ${logPath}`);
    process.exit(1);
  }

  const token = readAdminTokenForBrowser(repoRoot);
  const launchUrl = token ? `${appUrl}/#token=${encodeURIComponent(token)}` : appUrl;
  console.log(`[OuranaMail] Running in the background at ${appUrl} (PID ${child.pid})`);
  console.log(
    '[OuranaMail] You can safely close this window — email sync & scheduled sends will keep running.'
  );
  console.log(`[OuranaMail] Logs: ${logPath}`);
  console.log('[OuranaMail] Stop anytime: npm run stop  |  Auto-start on login: npm run service:install');

  if (!noOpen) {
    openBrowser(launchUrl);
  }
}

async function handleService(subcommand) {
  if (subcommand === 'install') {
    ensurePrepared();
    const res = installOsService(repoRoot);
    if (!res.ok) {
      console.error(`[OuranaMail] Failed to install auto-start service (${res.method}): ${res.error || 'unknown error'}`);
      process.exit(1);
    }
    console.log(`[OuranaMail] Auto-start service installed (${res.method}: ${res.name}).`);
    console.log(`[OuranaMail] Service file: ${res.artifactPath}`);
    if (res.warning) {
      console.warn(`[OuranaMail] Note: ${res.warning}`);
    }
    // Ensure server is running in the background right now (no browser pop unless desired)
    const { appUrl } = getAppEndpoint();
    const health = await probeHealth(`${appUrl}/api/health`);
    if (!health.ok) {
      await startServer({ foreground: false, noOpen: true });
    } else {
      console.log(`[OuranaMail] Background server is already running at ${appUrl}.`);
    }
    return;
  }

  if (subcommand === 'uninstall') {
    const res = uninstallOsService(repoRoot);
    await stopBackgroundProcess(repoRoot);
    if (res.removed) {
      console.log(`[OuranaMail] Auto-start service removed (${res.method}).`);
    } else {
      console.log('[OuranaMail] Auto-start service was not installed.');
    }
    return;
  }

  if (subcommand === 'status' || !subcommand) {
    await handleStatus();
    return;
  }

  console.error(`[OuranaMail] Unknown service subcommand: ${subcommand}`);
  console.error('Usage: node scripts/launch.mjs service [install|uninstall|status]');
  process.exit(1);
}

async function main() {
  checkNodeVersion();

  switch (cli.command) {
    case 'start':
      await startServer({ foreground: cli.foreground, noOpen: cli.noOpen });
      break;
    case 'stop':
      await handleStop();
      break;
    case 'restart':
      await handleStop();
      await startServer({ foreground: cli.foreground, noOpen: cli.noOpen });
      break;
    case 'status':
      await handleStatus();
      break;
    case 'service':
      await handleService(cli.subcommand);
      break;
    default:
      console.error(`[OuranaMail] Unknown command: ${cli.command}`);
      console.error(
        'Usage: node scripts/launch.mjs [start|stop|restart|status|service install|service uninstall|service status] [--foreground] [--no-open]'
      );
      process.exit(1);
  }
}

main().catch((err) => {
  console.error('[OuranaMail] Launcher error:', err);
  process.exit(1);
});
