#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  decideLaunchActions,
  readAdminTokenForBrowser,
  readHostFromEnvFile,
  readPortFromEnvFile,
  writeBuildStamp,
} from './launch-lib.mjs';
import {
  generateInstanceNonce,
  getLogFilePath,
  getOsServiceStatus,
  installOsService,
  isAutostartDeclined,
  isProcessRunning,
  markAutostartDeclined,
  parseLauncherArgs,
  readPidFile,
  removePidFile,
  restartOsService,
  stopBackgroundProcess,
  stopOsService,
  uninstallOsService,
} from './service-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const supervisorScript = path.join(__dirname, 'supervisor.mjs');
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

function promptYesNo(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === '' || trimmed === 'y' || trimmed === 'yes') {
        resolve(true);
      } else {
        resolve(false);
      }
    });
  });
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
    const pidLabel = pidAlive ? `supervisor PID ${pidRecord.pid}` : 'external/manual process';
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
  const svc = getOsServiceStatus(repoRoot);

  // On Linux systemd, stop the service unit cleanly so systemd does not restart it
  if (process.platform === 'linux' && svc.installed) {
    const svcRes = stopOsService('linux');
    if (svcRes.ok) {
      await stopBackgroundProcess(repoRoot, { appUrl });
      console.log('[OuranaMail] Stopped systemd user service (ouranamail.service).');
      return;
    }
  }

  const res = await stopBackgroundProcess(repoRoot, { appUrl });
  if (res.stopped) {
    const how = res.graceful ? 'gracefully' : res.forced ? 'forcibly' : 'via signal';
    console.log(`[OuranaMail] Stopped background server ${how} (PID ${res.pid}).`);
    return;
  }

  if (res.reason === 'supervisor_pid_mismatch' || res.reason === 'unverified_pid' || res.reason === 'nonce_mismatch' || res.reason === 'missing_nonce') {
    console.warn(`[OuranaMail] ${res.message}`);
    if (res.serverStopped) {
      console.log('[OuranaMail] The orphaned OuranaMail HTTP server was shut down gracefully.');
    }
    return;
  }

  // On macOS launchd, if still running under launchctl, ask launchd to stop it
  if (process.platform === 'darwin' && svc.installed) {
    const svcRes = stopOsService('darwin');
    if (svcRes.ok) {
      console.log('[OuranaMail] Stopped macOS LaunchAgent (com.aicqd.ouranamail).');
      return;
    }
  }

  const health = await probeHealth(`${appUrl}/api/health`);
  if (health.ok) {
    console.log(
      `[OuranaMail] ${res.message || `Could not verify instance nonce for the server responding at ${appUrl} (reason: ${res.reason}).`} Stop it manually in its terminal if started outside the launcher.`
    );
    return;
  }
  console.log('[OuranaMail] Server is not running.');
}

async function handleRestart({ noOpen }) {
  ensurePrepared();
  const { appUrl } = getAppEndpoint();
  const svc = getOsServiceStatus(repoRoot);

  if ((process.platform === 'darwin' || process.platform === 'linux') && svc.installed) {
    const res = restartOsService(process.platform);
    if (res.ok) {
      console.log(`[OuranaMail] Restarted OS service via: ${res.command}`);
      const ready = await waitForServer(appUrl);
      if (ready && !noOpen) {
        const token = readAdminTokenForBrowser(repoRoot);
        const launchUrl = token ? `${appUrl}/#token=${encodeURIComponent(token)}` : appUrl;
        openBrowser(launchUrl);
      }
      return;
    }
  }

  await handleStop();
  await startServer({ foreground: false, supervised: false, noOpen, noAutostart: true });
}

async function maybePromptForAutostart(noAutostart) {
  if (noAutostart) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  if (isAutostartDeclined(repoRoot)) return;
  const svc = getOsServiceStatus(repoRoot);
  if (svc.installed) return;

  console.log('');
  const accepted = await promptYesNo(
    'Start OuranaMail automatically when you log in? [Y/n] '
  );
  if (!accepted) {
    markAutostartDeclined(repoRoot);
    console.log('[OuranaMail] Auto-start skipped. You can enable it later in Settings or via enable-autostart-windows.bat / npm run service:install.');
    return;
  }

  // On macOS/Linux, hand off to launchd/systemd; on Windows, write the Startup VBS (supervisor is already running)
  const isUnixService = process.platform === 'darwin' || process.platform === 'linux';
  if (isUnixService) {
    await stopBackgroundProcess(repoRoot);
  }
  const installRes = installOsService(repoRoot, process.platform, process.execPath, {
    loadImmediately: isUnixService,
  });
  if (installRes.ok) {
    console.log(`[OuranaMail] Auto-start enabled (${installRes.method}: ${installRes.name}).`);
  } else {
    console.warn(`[OuranaMail] Could not enable auto-start automatically: ${installRes.error || 'unknown error'}`);
  }
}

async function startServer({ foreground, supervised, noOpen, noAutostart }) {
  const plan = ensurePrepared();
  const { appUrl } = getAppEndpoint();
  const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');

  // --supervised: used by macOS launchd / Linux systemd so the OS manager supervises our supervisor in foreground
  if (supervised) {
    const nonce = generateInstanceNonce();
    const child = spawn(process.execPath, [supervisorScript], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        OURANAMAIL_REPO_ROOT: repoRoot,
        OURANAMAIL_INSTANCE_NONCE: nonce,
      },
    });
    const forwardStop = () => {
      if (!child.killed) child.kill('SIGTERM');
    };
    process.on('SIGINT', forwardStop);
    process.on('SIGTERM', forwardStop);
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  const existingHealth = await probeHealth(`${appUrl}/api/health`);
  if (existingHealth.ok) {
    if (plan.needsInstall || plan.needsBuild) {
      const svc = getOsServiceStatus(repoRoot);
      if ((process.platform === 'darwin' || process.platform === 'linux') && svc.installed) {
        const res = restartOsService(process.platform);
        if (res.ok) {
          console.log(`[OuranaMail] Restarted upgraded service via: ${res.command}`);
          await waitForServer(appUrl);
          if (!noOpen) {
            const token = readAdminTokenForBrowser(repoRoot);
            const launchUrl = token ? `${appUrl}/#token=${encodeURIComponent(token)}` : appUrl;
            openBrowser(launchUrl);
          }
          return;
        }
      }
      const stopRes = await stopBackgroundProcess(repoRoot, { appUrl });
      if (stopRes.stopped) {
        console.log(`[OuranaMail] Restarting upgraded server (stopped old PID ${stopRes.pid})...`);
      } else {
        console.warn(
          `[OuranaMail] An existing server is running at ${appUrl} (${stopRes.reason}). Stop it manually and relaunch to load the new build.`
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
      await maybePromptForAutostart(noAutostart);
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

  // Default: spawn detached crash-recovery supervisor so closing this terminal never stops OuranaMail
  const logPath = getLogFilePath(repoRoot);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const nonce = generateInstanceNonce();

  console.log(`[OuranaMail] Starting background supervisor at ${appUrl} ...`);
  const supervisor = spawn(process.execPath, [supervisorScript], {
    cwd: repoRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      OURANAMAIL_REPO_ROOT: repoRoot,
      OURANAMAIL_INSTANCE_NONCE: nonce,
    },
  });

  if (!supervisor.pid) {
    console.error('[OuranaMail] Failed to spawn background supervisor process.');
    process.exit(1);
  }
  supervisor.unref();

  const ready = await waitForServer(appUrl);
  if (!ready) {
    console.error(`[OuranaMail] Server did not become ready within 20s. Check logs: ${logPath}`);
    process.exit(1);
  }

  const token = readAdminTokenForBrowser(repoRoot);
  const launchUrl = token ? `${appUrl}/#token=${encodeURIComponent(token)}` : appUrl;
  console.log(`[OuranaMail] Running in the background at ${appUrl} (supervisor PID ${supervisor.pid})`);
  console.log(
    '[OuranaMail] You can safely close this window — email sync, scheduled sends & crash recovery will keep running.'
  );
  console.log(`[OuranaMail] Logs: ${logPath}`);

  if (!noOpen) {
    openBrowser(launchUrl);
  }

  await maybePromptForAutostart(noAutostart);
}

async function handleService(subcommand) {
  if (subcommand === 'install') {
    ensurePrepared();
    const { appUrl } = getAppEndpoint();
    const isUnixService = process.platform === 'darwin' || process.platform === 'linux';

    // Stop any standalone supervisor before handing off to launchd/systemd on macOS/Linux,
    // or before restarting with a fresh build on Windows
    const existing = await probeHealth(`${appUrl}/api/health`);
    if (existing.ok) {
      await stopBackgroundProcess(repoRoot, { appUrl });
    }

    const res = installOsService(repoRoot, process.platform, process.execPath, {
      loadImmediately: isUnixService,
    });
    if (!res.ok) {
      console.error(
        `[OuranaMail] Failed to install auto-start service (${res.method}): ${res.error || 'unknown error'}`
      );
      process.exit(1);
    }
    console.log(`[OuranaMail] Auto-start service installed (${res.method}: ${res.name}).`);
    console.log(`[OuranaMail] Service file: ${res.artifactPath}`);

    if (isUnixService) {
      // Restart cleanly in case launchd/systemd was already loaded prior to upgrade
      restartOsService(process.platform);
      const ready = await waitForServer(appUrl);
      if (ready) {
        console.log(`[OuranaMail] Service is running at ${appUrl}.`);
      }
    } else {
      // On Windows, start the detached supervisor now
      await startServer({ foreground: false, supervised: false, noOpen: true, noAutostart: true });
    }
    return;
  }

  if (subcommand === 'uninstall') {
    const res = uninstallOsService(repoRoot);
    const { appUrl } = getAppEndpoint();
    await stopBackgroundProcess(repoRoot, { appUrl });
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
      await startServer({
        foreground: cli.foreground,
        supervised: cli.supervised,
        noOpen: cli.noOpen,
        noAutostart: cli.noAutostart,
      });
      break;
    case 'stop':
      await handleStop();
      break;
    case 'restart':
      await handleRestart({ noOpen: cli.noOpen });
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
        'Usage: node scripts/launch.mjs [start|stop|restart|status|service install|service uninstall|service status] [--foreground] [--supervised] [--no-open] [--no-autostart]'
      );
      process.exit(1);
  }
}

main().catch((err) => {
  console.error('[OuranaMail] Launcher error:', err);
  process.exit(1);
});
