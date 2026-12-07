#!/usr/bin/env node
/**
 * Cross-platform crash-recovery supervisor for OuranaMail.
 *
 * - Spawns `apps/server/dist/index.js` (or OURANAMAIL_SUPERVISOR_TARGET in tests)
 * - Writes `data/.ouranamail.pid` with { pid, childPid, startedAt, port, host, nonce }
 * - Rotates `data/ouranamail.log` at 5 MB (keeping .1..3) on startup and every hour
 * - Restarts the child on non-zero exit / crash with backoff 2s -> 5s -> 15s -> 60s -> 60s
 *   (resets backoff after 10 minutes of continuous uptime)
 * - Exits cleanly (code 0, no restart) when the child exits with code 0 (e.g. graceful
 *   POST /api/system/shutdown) or when the supervisor receives SIGINT/SIGTERM.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHostFromEnvFile, readPortFromEnvFile } from './launch-lib.mjs';
import {
  LOG_MAX_BYTES,
  LOG_MAX_FILES,
  RESTART_BACKOFF_MS,
  UPTIME_RESET_MS,
  generateInstanceNonce,
  getLogFilePath,
  getNextRestartDelayMs,
  readStopRequest,
  removePidFile,
  removeStopRequest,
  rotateLogFile,
  writePidFile,
} from './service-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(process.env.OURANAMAIL_REPO_ROOT || path.resolve(__dirname, '..'));
const serverEntry =
  process.env.OURANAMAIL_SUPERVISOR_TARGET ||
  path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');

const nonce = (process.env.OURANAMAIL_INSTANCE_NONCE || '').trim() || generateInstanceNonce();
const port = readPortFromEnvFile(repoRoot);
const host = readHostFromEnvFile(repoRoot);
const logPath = getLogFilePath(repoRoot);
const startedAt = new Date().toISOString();

const maxBytes = Number(process.env.OURANAMAIL_LOG_MAX_BYTES || LOG_MAX_BYTES);
const maxFiles = Number(process.env.OURANAMAIL_LOG_MAX_FILES || LOG_MAX_FILES);
const uptimeResetMs = Number(process.env.OURANAMAIL_SUPERVISOR_UPTIME_RESET_MS || UPTIME_RESET_MS);
const backoffMs = process.env.OURANAMAIL_SUPERVISOR_BACKOFF_MS
  ? process.env.OURANAMAIL_SUPERVISOR_BACKOFF_MS.split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0)
  : RESTART_BACKOFF_MS;

fs.mkdirSync(path.dirname(logPath), { recursive: true });

let logStream = null;

function openLogStream() {
  rotateLogFile(logPath, { maxBytes, maxFiles });
  logStream = fs.createWriteStream(logPath, { flags: 'a', mode: 0o600 });
  try {
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
}

function maybeRotateLogStream() {
  if (!fs.existsSync(logPath)) return;
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    return;
  }
  if (stat.size < maxBytes) return;
  if (logStream) {
    try {
      logStream.end();
    } catch {
      // ignore
    }
    logStream = null;
  }
  openLogStream();
}

function writeLog(line) {
  const text = `[${new Date().toISOString()}] [supervisor] ${line}\n`;
  if (logStream && !logStream.destroyed) {
    logStream.write(text);
  }
}

openLogStream();

const rotateTimer = setInterval(() => {
  maybeRotateLogStream();
}, 3_600_000);
rotateTimer.unref();

let stopping = false;
let currentChild = null;
let restartTimer = null;
let attempt = 0;

function checkStopRequestFile() {
  if (stopping) return true;
  const requestedNonce = readStopRequest(repoRoot);
  if (requestedNonce && requestedNonce === nonce) {
    removeStopRequest(repoRoot);
    handleStopSignal('stop-request');
    return true;
  }
  return false;
}

const stopPollTimer = setInterval(() => {
  checkStopRequestFile();
}, 500);

function updatePidRecord(childPid = null) {
  writePidFile(repoRoot, {
    pid: process.pid,
    childPid,
    startedAt,
    port,
    host,
    nonce,
  });
}

function cleanupAndExit(code = 0) {
  clearInterval(rotateTimer);
  clearInterval(stopPollTimer);
  if (restartTimer) clearTimeout(restartTimer);
  removePidFile(repoRoot, nonce);
  if (logStream && !logStream.destroyed) {
    logStream.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 500).unref();
  } else {
    process.exit(code);
  }
}

function spawnServer() {
  if (stopping || checkStopRequestFile()) return;

  maybeRotateLogStream();
  const childStartedAt = Date.now();

  const child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      OURANAMAIL_BACKGROUND: '1',
      OURANAMAIL_SUPERVISED: '1',
      OURANAMAIL_INSTANCE_NONCE: nonce,
    },
  });

  currentChild = child;
  updatePidRecord(child.pid ?? null);
  writeLog(`Started OuranaMail server (child PID ${child.pid ?? 'unknown'})`);

  const forwardChunk = (chunk) => {
    if (logStream && !logStream.destroyed) {
      logStream.write(chunk);
    }
  };
  child.stdout?.on('data', forwardChunk);
  child.stderr?.on('data', forwardChunk);

  child.on('error', (err) => {
    writeLog(`Failed to spawn server: ${err.message}`);
  });

  child.on('exit', (code, signal) => {
    currentChild = null;
    const uptimeMs = Date.now() - childStartedAt;

    if (stopping || checkStopRequestFile()) {
      writeLog(`Server stopped cleanly during supervisor shutdown (code=${code}, signal=${signal})`);
      cleanupAndExit(0);
      return;
    }

    // Intentional clean exit (e.g., POST /api/system/shutdown) -> do NOT restart
    if (code === 0 && !signal) {
      writeLog('Server exited cleanly with code 0; supervisor exiting.');
      cleanupAndExit(0);
      return;
    }

    const { delayMs, nextAttempt } = getNextRestartDelayMs(attempt, uptimeMs, {
      backoffMs: backoffMs.length ? backoffMs : RESTART_BACKOFF_MS,
      uptimeResetMs,
    });
    attempt = nextAttempt;
    writeLog(
      `Server exited unexpectedly (code=${code}, signal=${signal}, uptime=${Math.round(
        uptimeMs / 1000
      )}s). Restarting in ${delayMs}ms (attempt ${attempt})...`
    );

    restartTimer = setTimeout(() => {
      restartTimer = null;
      spawnServer();
    }, delayMs);
  });
}

function handleStopSignal(sig) {
  if (stopping) return;
  stopping = true;
  writeLog(`Received ${sig}; stopping OuranaMail server...`);
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (currentChild && !currentChild.killed) {
    try {
      currentChild.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (currentChild && !currentChild.killed) {
        try {
          currentChild.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      cleanupAndExit(0);
    }, 4000).unref();
  } else {
    cleanupAndExit(0);
  }
}

process.on('SIGINT', () => handleStopSignal('SIGINT'));
process.on('SIGTERM', () => handleStopSignal('SIGTERM'));

updatePidRecord(null);
spawnServer();
