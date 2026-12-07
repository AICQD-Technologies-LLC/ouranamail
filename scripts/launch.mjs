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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const args = new Set(process.argv.slice(2));
const noOpen = args.has('--no-open');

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

function runSync(command, commandArgs, label) {
  console.log(`[OuranaMail] ${label}...`);
  return spawnSync(command, commandArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: isWin,
  });
}

function runSyncOrExit(command, commandArgs, label) {
  const res = runSync(command, commandArgs, label);
  if (res.status !== 0) {
    console.error(`[OuranaMail] Failed during: ${label}`);
    process.exit(res.status ?? 1);
  }
}

function probeHealth(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(url, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await probeHealth(`${url}/api/health`)) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function main() {
  checkNodeVersion();

  const envPath = path.join(repoRoot, '.env');
  const envExamplePath = path.join(repoRoot, '.env.example');
  if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
    fs.copyFileSync(envExamplePath, envPath);
    console.log('[OuranaMail] Created .env from .env.example');
  }

  const plan = decideLaunchActions(repoRoot);

  if (plan.needsInstall) {
    const ciRes = runSync(npmCmd, ['ci'], 'Syncing dependencies (npm ci)');
    if (ciRes.status !== 0) {
      console.warn('[OuranaMail] npm ci failed; falling back to npm install...');
      runSyncOrExit(npmCmd, ['install'], 'Installing dependencies (npm install)');
    }
  }

  if (plan.needsBuild) {
    runSyncOrExit(
      npmCmd,
      ['run', 'build'],
      `Building OuranaMail (${plan.reasons.join(', ')})`
    );
  }

  if (plan.needsInstall || plan.needsBuild) {
    writeBuildStamp(repoRoot, plan.stamp);
  }

  const port = readPortFromEnvFile(repoRoot);
  const bindHost = readHostFromEnvFile(repoRoot);
  const browseHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost;
  const appUrl = `http://${browseHost}:${port}`;
  const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');

  console.log(`[OuranaMail] Starting server at ${appUrl} ...`);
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
    const launchUrl = token
      ? `${appUrl}/#token=${encodeURIComponent(token)}`
      : appUrl;
    console.log(`[OuranaMail] Ready at ${appUrl} (press Ctrl+C to stop)`);
    if (!noOpen) {
      openBrowser(launchUrl);
    }
  }
}

main().catch((err) => {
  console.error('[OuranaMail] Launcher error:', err);
  process.exit(1);
});
