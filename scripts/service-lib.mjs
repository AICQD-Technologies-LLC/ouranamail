import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  readAdminTokenForBrowser,
  readHostFromEnvFile,
  readPortFromEnvFile,
} from './launch-lib.mjs';

export const WINDOWS_TASK_NAME = 'OuranaMail';
export const MAC_LAUNCH_AGENT_LABEL = 'com.aicqd.ouranamail';
export const LINUX_SERVICE_NAME = 'ouranamail.service';

export const LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
export const LOG_MAX_FILES = 3;

export const RESTART_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000];
export const UPTIME_RESET_MS = 10 * 60 * 1000; // 10 minutes

export function getPidFilePath(repoRoot) {
  return path.join(repoRoot, 'data', '.ouranamail.pid');
}

export function getLogFilePath(repoRoot) {
  return path.join(repoRoot, 'data', 'ouranamail.log');
}

export function getAutostartDeclinedPath(repoRoot) {
  return path.join(repoRoot, 'data', '.autostart-declined');
}

export function isAutostartDeclined(repoRoot) {
  return fs.existsSync(getAutostartDeclinedPath(repoRoot));
}

export function markAutostartDeclined(repoRoot) {
  const p = getAutostartDeclinedPath(repoRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `declined_at=${new Date().toISOString()}\n`, 'utf8');
}

export function clearAutostartDeclined(repoRoot) {
  const p = getAutostartDeclinedPath(repoRoot);
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // Ignore cleanup errors
  }
}

export function getWindowsHiddenVbsPath(repoRoot) {
  return path.join(repoRoot, 'data', 'start-hidden.vbs');
}

export function getWindowsStartupFallbackPath(env = process.env) {
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(
    appData,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'OuranaMail.vbs'
  );
}

export function getMacLaunchAgentPath(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_LAUNCH_AGENT_LABEL}.plist`);
}

export function getLinuxSystemdUnitPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'systemd', 'user', LINUX_SERVICE_NAME);
}

/**
 * Parse CLI arguments for scripts/launch.mjs.
 * Supported commands:
 *   start (default) [--foreground|-f] [--supervised] [--no-open] [--no-autostart]
 *   stop
 *   restart [--no-open]
 *   status
 *   service install | uninstall | status
 */
export function parseLauncherArgs(argv) {
  const positionals = [];
  let foreground = false;
  let supervised = false;
  let noOpen = false;
  let noAutostart = false;

  for (const arg of argv) {
    if (arg === '--foreground' || arg === '-f') {
      foreground = true;
    } else if (arg === '--supervised') {
      supervised = true;
    } else if (arg === '--no-open') {
      noOpen = true;
    } else if (arg === '--no-autostart') {
      noAutostart = true;
    } else if (!arg.startsWith('-')) {
      positionals.push(arg.toLowerCase());
    }
  }

  const command = positionals[0] || 'start';
  const subcommand = positionals[1] || null;
  return { command, subcommand, foreground, supervised, noOpen, noAutostart };
}

/**
 * Compute restart delay and next attempt counter for supervisor crash recovery.
 * Backoff schedule: 2s, 5s, 15s, 60s, then every 60s.
 * Resets backoff to 0 if the child ran for >= uptimeResetMs (default 10 minutes).
 */
export function getNextRestartDelayMs(
  attempt,
  uptimeMs,
  { backoffMs = RESTART_BACKOFF_MS, uptimeResetMs = UPTIME_RESET_MS } = {}
) {
  const effectiveAttempt = uptimeMs >= uptimeResetMs ? 0 : Math.max(0, attempt);
  const idx = Math.min(effectiveAttempt, backoffMs.length - 1);
  return {
    delayMs: backoffMs[idx],
    nextAttempt: effectiveAttempt + 1,
  };
}

/**
 * Rotate logPath if it exists and is >= maxBytes, keeping maxFiles backups (.1 .. .maxFiles).
 * Returns true if rotated, false otherwise.
 */
export function rotateLogFile(
  logPath,
  { maxBytes = LOG_MAX_BYTES, maxFiles = LOG_MAX_FILES } = {}
) {
  if (!fs.existsSync(logPath)) return false;
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    return false;
  }
  if (stat.size < maxBytes) return false;

  const oldest = `${logPath}.${maxFiles}`;
  try {
    if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
  } catch {
    // ignore
  }

  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${i}`;
    const dst = `${logPath}.${i + 1}`;
    if (fs.existsSync(src)) {
      try {
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(src, dst);
      } catch {
        // ignore
      }
    }
  }

  const firstBackup = `${logPath}.1`;
  try {
    if (fs.existsSync(firstBackup)) fs.unlinkSync(firstBackup);
    fs.renameSync(logPath, firstBackup);
    return true;
  } catch {
    return false;
  }
}

export function generateInstanceNonce() {
  return crypto.randomBytes(16).toString('hex');
}

export function readPidFile(repoRoot) {
  const pidPath = getPidFilePath(repoRoot);
  if (!fs.existsSync(pidPath)) return null;
  try {
    const raw = fs.readFileSync(pidPath, 'utf8').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      return { pid: Number(raw) };
    }
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function writePidFile(repoRoot, info) {
  const pidPath = getPidFilePath(repoRoot);
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, JSON.stringify(info, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(pidPath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
}

export function removePidFile(repoRoot, expectedNonce = null) {
  const pidPath = getPidFilePath(repoRoot);
  try {
    if (!fs.existsSync(pidPath)) return;
    if (expectedNonce) {
      const current = readPidFile(repoRoot);
      if (current?.nonce && current.nonce !== expectedNonce) return;
    }
    fs.unlinkSync(pidPath);
  } catch {
    // Ignore cleanup errors
  }
}

export function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function httpJsonRequest(urlStr, { method = 'GET', headers = {}, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve({ ok: false, status: 0, data: null });
      return;
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method,
        headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk.toString();
        });
        res.on('end', () => {
          let data = null;
          try {
            data = body ? JSON.parse(body) : null;
          } catch {
            data = null;
          }
          resolve({
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            status: res.statusCode ?? 0,
            data,
          });
        });
      }
    );
    req.on('error', () => resolve({ ok: false, status: 0, data: null }));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ ok: false, status: 0, data: null });
    });
    req.end();
  });
}

export async function fetchInstanceInfo(appUrl, adminToken) {
  if (!adminToken) return null;
  const res = await httpJsonRequest(`${appUrl}/api/system/instance`, {
    method: 'GET',
    headers: { 'X-Admin-Token': adminToken },
    timeoutMs: 2000,
  });
  if (!res.ok || !res.data || typeof res.data !== 'object') return null;
  return res.data;
}

export async function requestGracefulShutdown(appUrl, adminToken) {
  if (!adminToken) return { ok: false, status: 0, data: null };
  return httpJsonRequest(`${appUrl}/api/system/shutdown`, {
    method: 'POST',
    headers: { 'X-Admin-Token': adminToken },
    timeoutMs: 2500,
  });
}

function resolveAppUrl(repoRoot, record) {
  const port =
    typeof record?.port === 'number' && Number.isInteger(record.port)
      ? record.port
      : readPortFromEnvFile(repoRoot);
  const rawHost =
    typeof record?.host === 'string' && record.host.trim()
      ? record.host.trim()
      : readHostFromEnvFile(repoRoot);
  const browseHost = rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost;
  return `http://${browseHost}:${port}`;
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !isProcessRunning(pid);
}

/**
 * Safely stop the OuranaMail background supervisor/server.
 * NEVER kills a process based only on a PID number:
 *   1. Confirms the OuranaMail server on the configured port reports the exact
 *      same `nonce` stored in data/.ouranamail.pid via admin GET /api/system/instance.
 *   2. Prefers graceful shutdown via admin POST /api/system/shutdown.
 *   3. Falls back to SIGTERM/SIGKILL ONLY when the nonce matched.
 */
export async function stopBackgroundProcess(
  repoRoot,
  { timeoutMs = 5000, adminToken = null, appUrl = null } = {}
) {
  const record = readPidFile(repoRoot);
  if (!record) {
    return { stopped: false, reason: 'no_pid_file' };
  }

  const { pid, nonce } = record;
  if (!isProcessRunning(pid)) {
    removePidFile(repoRoot);
    return { stopped: false, reason: 'stale_pid', pid };
  }

  // Without a stored nonce we refuse to blindly signal a PID
  if (!nonce || typeof nonce !== 'string') {
    removePidFile(repoRoot);
    return { stopped: false, reason: 'missing_nonce', pid };
  }

  const resolvedUrl = appUrl || resolveAppUrl(repoRoot, record);
  const resolvedToken = adminToken ?? readAdminTokenForBrowser(repoRoot);

  // Verify the live server on the configured port reports the EXACT same nonce
  const instance = await fetchInstanceInfo(resolvedUrl, resolvedToken);
  if (!instance || instance.nonce !== nonce) {
    // Stale PID file (or PID recycled by an unrelated process): do NOT signal it!
    removePidFile(repoRoot, nonce);
    return {
      stopped: false,
      reason: instance ? 'nonce_mismatch' : 'instance_unreachable',
      pid,
    };
  }

  // Preferred path: graceful HTTP shutdown
  await requestGracefulShutdown(resolvedUrl, resolvedToken);
  if (await waitForPidExit(pid, timeoutMs)) {
    removePidFile(repoRoot, nonce);
    return { stopped: true, pid, graceful: true };
  }

  // Fallback: signal ONLY because the nonce was positively verified above
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Ignore if already exited
  }
  if (await waitForPidExit(pid, 3000)) {
    removePidFile(repoRoot, nonce);
    return { stopped: true, pid, graceful: false };
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore
  }
  await waitForPidExit(pid, 1000);
  removePidFile(repoRoot, nonce);
  return { stopped: !isProcessRunning(pid), pid, forced: true };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeVbsString(str) {
  return String(str).replace(/"/g, '""');
}

function escapeSystemdArg(str) {
  return '"' + String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Generates a silent VBScript launcher for Windows (window style 0 = hidden).
 * Resolves `node.exe` dynamically from %PATH% at login with a fallback to the
 * stored `nodePath`, then launches `scripts\launch.mjs --no-open` (which starts
 * the detached supervisor without flashing any console window and handles upgrades).
 */
export function generateWindowsHiddenVbs({ nodePath, repoRoot }) {
  const launchScript = path.win32.join(repoRoot, 'scripts', 'launch.mjs');
  return [
    "' OuranaMail silent background launcher (auto-generated)",
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `fallbackNode = "${escapeVbsString(nodePath)}"`,
    'nodeExe = ""',
    'pathEnv = shell.ExpandEnvironmentStrings("%PATH%")',
    'For Each p In Split(pathEnv, ";")',
    '  p = Trim(Replace(p, """", ""))',
    '  If Len(p) > 0 Then',
    '    If Right(p, 1) = "\\" Then p = Left(p, Len(p) - 1)',
    '    If fso.FileExists(p & "\\node.exe") Then',
    '      nodeExe = p & "\\node.exe"',
    '      Exit For',
    '    End If',
    '  End If',
    'Next',
    'If nodeExe = "" Then nodeExe = fallbackNode',
    `shell.CurrentDirectory = "${escapeVbsString(repoRoot)}"`,
    `launchScript = "${escapeVbsString(launchScript)}"`,
    'shell.Run """" & nodeExe & """ """ & launchScript & """ --no-open", 0, False',
    '',
  ].join('\r\n');
}

/**
 * Write a Windows .vbs file encoded as UTF-16LE with a BOM (0xFF 0xFE),
 * which Windows Script Host requires for non-ASCII / Unicode paths.
 */
export function writeWindowsVbsFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(content, 'utf16le');
  fs.writeFileSync(filePath, Buffer.concat([bom, body]));
}

export function readWindowsVbsFile(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  return buf.toString('utf8');
}

/**
 * Generates a macOS LaunchAgent plist for per-user background auto-start on login.
 * Runs `node scripts/launch.mjs --no-open --supervised` so upgrades rebuild automatically
 * and the supervisor manages crash backoff + log rotation in launchd's foreground.
 */
export function generateMacLaunchAgentPlist({
  nodePath,
  repoRoot,
  logPath,
  label = MAC_LAUNCH_AGENT_LABEL,
}) {
  const launchScript = path.posix.join(repoRoot.replace(/\\/g, '/'), 'scripts', 'launch.mjs');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(launchScript)}</string>
    <string>--no-open</string>
    <string>--supervised</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>OURANAMAIL_BACKGROUND</key>
    <string>1</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
}

/**
 * Generates a Linux systemd --user service unit for per-user background auto-start.
 * Runs `node scripts/launch.mjs --no-open --supervised` so upgrades rebuild automatically.
 */
export function generateLinuxSystemdUnit({ nodePath, repoRoot, logPath }) {
  const launchScript = path.posix.join(repoRoot.replace(/\\/g, '/'), 'scripts', 'launch.mjs');
  return `[Unit]
Description=OuranaMail Local Email & MCP Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${repoRoot}
Environment=OURANAMAIL_BACKGROUND=1
ExecStart=${escapeSystemdArg(nodePath)} ${escapeSystemdArg(launchScript)} --no-open --supervised
Restart=on-failure
RestartSec=5
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
}

export function getServiceRestartCommand(platform = process.platform, uid = null) {
  if (platform === 'darwin') {
    const resolvedUid = uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
    return {
      command: 'launchctl',
      args: ['kickstart', '-k', `gui/${resolvedUid}/${MAC_LAUNCH_AGENT_LABEL}`],
    };
  }
  if (platform === 'linux') {
    return {
      command: 'systemctl',
      args: ['--user', 'restart', LINUX_SERVICE_NAME],
    };
  }
  return null;
}

export function getServiceStopCommand(platform = process.platform) {
  if (platform === 'linux') {
    return {
      command: 'systemctl',
      args: ['--user', 'stop', LINUX_SERVICE_NAME],
    };
  }
  if (platform === 'darwin') {
    return {
      command: 'launchctl',
      args: ['stop', MAC_LAUNCH_AGENT_LABEL],
    };
  }
  return null;
}

export function restartOsService(platform = process.platform) {
  const spec = getServiceRestartCommand(platform);
  if (!spec) return { ok: false, supported: false };
  const res = spawnSync(spec.command, spec.args, { encoding: 'utf8' });
  return {
    ok: res.status === 0,
    supported: true,
    command: `${spec.command} ${spec.args.join(' ')}`,
    error: res.status === 0 ? undefined : (res.stderr || res.stdout || '').trim(),
  };
}

export function stopOsService(platform = process.platform) {
  const spec = getServiceStopCommand(platform);
  if (!spec) return { ok: false, supported: false };
  const res = spawnSync(spec.command, spec.args, { encoding: 'utf8' });
  return {
    ok: res.status === 0,
    supported: true,
    command: `${spec.command} ${spec.args.join(' ')}`,
    error: res.status === 0 ? undefined : (res.stderr || res.stdout || '').trim(),
  };
}

export function installOsService(
  repoRoot,
  platform = process.platform,
  nodePath = process.execPath,
  { loadImmediately = true } = {}
) {
  const logPath = getLogFilePath(repoRoot);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  clearAutostartDeclined(repoRoot);

  if (platform === 'win32') {
    const vbsPath = getWindowsHiddenVbsPath(repoRoot);
    const vbsContent = generateWindowsHiddenVbs({ nodePath, repoRoot });
    writeWindowsVbsFile(vbsPath, vbsContent);

    // Use the per-user Windows Startup folder directly: works without admin rights or UAC prompts
    const startupVbs = getWindowsStartupFallbackPath();
    writeWindowsVbsFile(startupVbs, vbsContent);
    return {
      ok: true,
      method: 'windows-startup-folder',
      name: 'OuranaMail.vbs',
      artifactPath: startupVbs,
    };
  }

  if (platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(
      plistPath,
      generateMacLaunchAgentPlist({ nodePath, repoRoot, logPath }),
      'utf8'
    );
    if (!loadImmediately) {
      return {
        ok: true,
        method: 'macos-launchd',
        name: MAC_LAUNCH_AGENT_LABEL,
        artifactPath: plistPath,
      };
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    if (uid !== '') {
      spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      const boot = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], {
        encoding: 'utf8',
      });
      if (boot.status === 0) {
        return {
          ok: true,
          method: 'macos-launchd',
          name: MAC_LAUNCH_AGENT_LABEL,
          artifactPath: plistPath,
        };
      }
    }
    const load = spawnSync('launchctl', ['load', '-w', plistPath], { encoding: 'utf8' });
    return {
      ok: load.status === 0,
      method: 'macos-launchd',
      name: MAC_LAUNCH_AGENT_LABEL,
      artifactPath: plistPath,
      error: load.status === 0 ? undefined : (load.stderr || load.stdout || '').trim(),
    };
  }

  // Linux (systemd --user)
  const unitPath = getLinuxSystemdUnitPath();
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(
    unitPath,
    generateLinuxSystemdUnit({ nodePath, repoRoot, logPath }),
    'utf8'
  );
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  const enableArgs = loadImmediately
    ? ['--user', 'enable', '--now', LINUX_SERVICE_NAME]
    : ['--user', 'enable', LINUX_SERVICE_NAME];
  const enable = spawnSync('systemctl', enableArgs, { encoding: 'utf8' });
  return {
    ok: enable.status === 0,
    method: 'linux-systemd-user',
    name: LINUX_SERVICE_NAME,
    artifactPath: unitPath,
    error: enable.status === 0 ? undefined : (enable.stderr || enable.stdout || '').trim(),
  };
}

export function uninstallOsService(
  repoRoot,
  platform = process.platform,
  { stopNow = true } = {}
) {
  if (platform === 'win32') {
    const res = spawnSync('schtasks.exe', ['/Delete', '/F', '/TN', WINDOWS_TASK_NAME], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const vbsPath = getWindowsHiddenVbsPath(repoRoot);
    const startupVbs = getWindowsStartupFallbackPath();
    let removedFiles = false;
    for (const p of [vbsPath, startupVbs]) {
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
          removedFiles = true;
        } catch {
          // ignore
        }
      }
    }
    return {
      ok: true,
      method: 'windows-startup-folder',
      removed: res.status === 0 || removedFiles,
    };
  }

  if (platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    if (stopNow) {
      if (uid !== '') {
        spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      } else {
        spawnSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
      }
    }
    const existed = fs.existsSync(plistPath);
    if (existed) fs.unlinkSync(plistPath);
    return { ok: true, method: 'macos-launchd', removed: existed };
  }

  const unitPath = getLinuxSystemdUnitPath();
  const disableArgs = stopNow
    ? ['--user', 'disable', '--now', LINUX_SERVICE_NAME]
    : ['--user', 'disable', LINUX_SERVICE_NAME];
  spawnSync('systemctl', disableArgs, { stdio: 'ignore' });
  const existed = fs.existsSync(unitPath);
  if (existed) fs.unlinkSync(unitPath);
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  return { ok: true, method: 'linux-systemd-user', removed: existed };
}

export function getOsServiceStatus(repoRoot, platform = process.platform) {
  if (platform === 'win32') {
    const startupVbs = getWindowsStartupFallbackPath();
    if (fs.existsSync(startupVbs)) {
      return {
        installed: true,
        method: 'windows-startup-folder',
        name: 'OuranaMail.vbs',
        artifactPath: startupVbs,
        platform,
      };
    }
    const query = spawnSync('schtasks.exe', ['/Query', '/TN', WINDOWS_TASK_NAME], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (query.status === 0) {
      return {
        installed: true,
        method: 'windows-task-scheduler',
        name: WINDOWS_TASK_NAME,
        artifactPath: getWindowsHiddenVbsPath(repoRoot),
        platform,
      };
    }
    return {
      installed: false,
      method: 'windows-startup-folder',
      name: 'OuranaMail.vbs',
      artifactPath: startupVbs,
      platform,
    };
  }

  if (platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    return {
      installed: fs.existsSync(plistPath),
      method: 'macos-launchd',
      name: MAC_LAUNCH_AGENT_LABEL,
      artifactPath: plistPath,
      platform,
    };
  }

  const unitPath = getLinuxSystemdUnitPath();
  return {
    installed: fs.existsSync(unitPath),
    method: 'linux-systemd-user',
    name: LINUX_SERVICE_NAME,
    artifactPath: unitPath,
    platform,
  };
}
