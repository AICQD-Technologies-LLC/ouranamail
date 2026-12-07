import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WINDOWS_TASK_NAME = 'OuranaMail';
export const MAC_LAUNCH_AGENT_LABEL = 'com.aicqd.ouranamail';
export const LINUX_SERVICE_NAME = 'ouranamail.service';

export function getPidFilePath(repoRoot) {
  return path.join(repoRoot, 'data', '.ouranamail.pid');
}

export function getLogFilePath(repoRoot) {
  return path.join(repoRoot, 'data', 'ouranamail.log');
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
 *   start (default) [--foreground|-f] [--no-open]
 *   stop
 *   restart [--no-open]
 *   status
 *   service install | uninstall | status
 */
export function parseLauncherArgs(argv) {
  const positionals = [];
  let foreground = false;
  let noOpen = false;

  for (const arg of argv) {
    if (arg === '--foreground' || arg === '-f') {
      foreground = true;
    } else if (arg === '--no-open') {
      noOpen = true;
    } else if (!arg.startsWith('-')) {
      positionals.push(arg.toLowerCase());
    }
  }

  const command = positionals[0] || 'start';
  const subcommand = positionals[1] || null;
  return { command, subcommand, foreground, noOpen };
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

export function removePidFile(repoRoot) {
  const pidPath = getPidFilePath(repoRoot);
  try {
    if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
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

export async function stopBackgroundProcess(repoRoot, timeoutMs = 5000) {
  const record = readPidFile(repoRoot);
  if (!record) {
    return { stopped: false, reason: 'no_pid_file' };
  }
  const { pid } = record;
  if (!isProcessRunning(pid)) {
    removePidFile(repoRoot);
    return { stopped: false, reason: 'stale_pid', pid };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Ignore if already exited
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) {
      removePidFile(repoRoot);
      return { stopped: true, pid };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  // Fallback force-kill if process ignored SIGTERM
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore
  }
  await new Promise((r) => setTimeout(r, 200));
  removePidFile(repoRoot);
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
 * Runs `node.exe scripts\launch.mjs --no-open`, which starts the detached server
 * without flashing any console window and handles auto-rebuild after upgrades.
 */
export function generateWindowsHiddenVbs({ nodePath, repoRoot }) {
  const launchScript = path.win32.join(repoRoot, 'scripts', 'launch.mjs');
  const cmd = `"${nodePath}" "${launchScript}" --no-open`;
  return [
    "' OuranaMail silent background launcher (auto-generated)",
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = "${escapeVbsString(repoRoot)}"`,
    `shell.Run "${escapeVbsString(cmd)}", 0, False`,
    '',
  ].join('\r\n');
}

/**
 * Generates a macOS LaunchAgent plist for per-user background auto-start on login.
 */
export function generateMacLaunchAgentPlist({
  nodePath,
  serverDist,
  repoRoot,
  logPath,
  label = MAC_LAUNCH_AGENT_LABEL,
}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(serverDist)}</string>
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
 */
export function generateLinuxSystemdUnit({ nodePath, serverDist, repoRoot, logPath }) {
  return `[Unit]
Description=OuranaMail Local Email & MCP Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${repoRoot}
Environment=OURANAMAIL_BACKGROUND=1
ExecStart=${escapeSystemdArg(nodePath)} ${escapeSystemdArg(serverDist)}
Restart=on-failure
RestartSec=5
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
}

export function installOsService(repoRoot, platform = process.platform, nodePath = process.execPath) {
  const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');
  const logPath = getLogFilePath(repoRoot);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  if (platform === 'win32') {
    const vbsPath = getWindowsHiddenVbsPath(repoRoot);
    const vbsContent = generateWindowsHiddenVbs({ nodePath, repoRoot });
    fs.writeFileSync(vbsPath, vbsContent, 'utf8');

    // Use the per-user Windows Startup folder directly: works without admin rights or UAC prompts
    const startupVbs = getWindowsStartupFallbackPath();
    fs.mkdirSync(path.dirname(startupVbs), { recursive: true });
    fs.writeFileSync(startupVbs, vbsContent, 'utf8');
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
      generateMacLaunchAgentPlist({ nodePath, serverDist, repoRoot, logPath }),
      'utf8'
    );
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    if (uid !== '') {
      spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      const boot = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], {
        encoding: 'utf8',
      });
      if (boot.status === 0) {
        return { ok: true, method: 'macos-launchd', name: MAC_LAUNCH_AGENT_LABEL, artifactPath: plistPath };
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
    generateLinuxSystemdUnit({ nodePath, serverDist, repoRoot, logPath }),
    'utf8'
  );
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  const enable = spawnSync('systemctl', ['--user', 'enable', '--now', LINUX_SERVICE_NAME], {
    encoding: 'utf8',
  });
  return {
    ok: enable.status === 0,
    method: 'linux-systemd-user',
    name: LINUX_SERVICE_NAME,
    artifactPath: unitPath,
    error: enable.status === 0 ? undefined : (enable.stderr || enable.stdout || '').trim(),
  };
}

export function uninstallOsService(repoRoot, platform = process.platform) {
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
      ok: res.status === 0 || removedFiles,
      method: 'windows-task-scheduler',
      removed: res.status === 0 || removedFiles,
    };
  }

  if (platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    if (uid !== '') {
      spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } else {
      spawnSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
    }
    const existed = fs.existsSync(plistPath);
    if (existed) fs.unlinkSync(plistPath);
    return { ok: true, method: 'macos-launchd', removed: existed };
  }

  const unitPath = getLinuxSystemdUnitPath();
  spawnSync('systemctl', ['--user', 'disable', '--now', LINUX_SERVICE_NAME], { stdio: 'ignore' });
  const existed = fs.existsSync(unitPath);
  if (existed) fs.unlinkSync(unitPath);
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  return { ok: true, method: 'linux-systemd-user', removed: existed };
}

export function getOsServiceStatus(repoRoot, platform = process.platform) {
  if (platform === 'win32') {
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
      };
    }
    const startupVbs = getWindowsStartupFallbackPath();
    if (fs.existsSync(startupVbs)) {
      return {
        installed: true,
        method: 'windows-startup-folder',
        name: 'OuranaMail.vbs',
        artifactPath: startupVbs,
      };
    }
    return { installed: false, method: 'windows-task-scheduler', name: WINDOWS_TASK_NAME };
  }

  if (platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    return {
      installed: fs.existsSync(plistPath),
      method: 'macos-launchd',
      name: MAC_LAUNCH_AGENT_LABEL,
      artifactPath: plistPath,
    };
  }

  const unitPath = getLinuxSystemdUnitPath();
  return {
    installed: fs.existsSync(unitPath),
    method: 'linux-systemd-user',
    name: LINUX_SERVICE_NAME,
    artifactPath: unitPath,
  };
}
