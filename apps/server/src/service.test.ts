import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadServiceLib(): Promise<any> {
  const modPath = path.join(repoRoot, 'scripts', 'service-lib.mjs');
  return import(`file:///${modPath.replace(/\\/g, '/')}`);
}

describe('Cross-platform Background Daemon & OS Service Support', () => {
  it('parses launcher subcommands and flags accurately', async () => {
    const lib = await loadServiceLib();
    expect(lib.parseLauncherArgs([])).toEqual({
      command: 'start',
      subcommand: null,
      foreground: false,
      noOpen: false,
    });
    expect(lib.parseLauncherArgs(['--foreground', '--no-open'])).toEqual({
      command: 'start',
      subcommand: null,
      foreground: true,
      noOpen: true,
    });
    expect(lib.parseLauncherArgs(['-f'])).toEqual({
      command: 'start',
      subcommand: null,
      foreground: true,
      noOpen: false,
    });
    expect(lib.parseLauncherArgs(['stop'])).toEqual({
      command: 'stop',
      subcommand: null,
      foreground: false,
      noOpen: false,
    });
    expect(lib.parseLauncherArgs(['service', 'install'])).toEqual({
      command: 'service',
      subcommand: 'install',
      foreground: false,
      noOpen: false,
    });
    expect(lib.parseLauncherArgs(['service', 'uninstall'])).toEqual({
      command: 'service',
      subcommand: 'uninstall',
      foreground: false,
      noOpen: false,
    });
  });

  it('writes, reads, and cleans up stale PID files safely', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-pid-'));
    try {
      expect(lib.readPidFile(tmpDir)).toBeNull();
      lib.writePidFile(tmpDir, {
        pid: 99999999,
        port: 4545,
        host: '127.0.0.1',
        startedAt: '2026-12-07T00:00:00.000Z',
      });
      const read = lib.readPidFile(tmpDir);
      expect(read?.pid).toBe(99999999);
      expect(read?.port).toBe(4545);

      const stopRes = await lib.stopBackgroundProcess(tmpDir);
      expect(stopRes.stopped).toBe(false);
      expect(stopRes.reason).toBe('stale_pid');
      expect(lib.readPidFile(tmpDir)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops a live detached background Node process via PID file', async () => {
    const lib = await loadServiceLib();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ouranamail-bg-'));
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();

    try {
      expect(child.pid).toBeGreaterThan(0);
      expect(lib.isProcessRunning(child.pid)).toBe(true);
      lib.writePidFile(tmpDir, { pid: child.pid, port: 4545, host: '127.0.0.1' });

      const stopRes = await lib.stopBackgroundProcess(tmpDir, 4000);
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.pid).toBe(child.pid);
      expect(lib.isProcessRunning(child.pid)).toBe(false);
      expect(lib.readPidFile(tmpDir)).toBeNull();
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

  it('generates valid Windows hidden VBScript launcher with hidden window mode 0', async () => {
    const lib = await loadServiceLib();
    const vbs = lib.generateWindowsHiddenVbs({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      repoRoot: 'D:\\Visual Studio Projects\\ouranamail',
    });
    expect(vbs).toContain('CreateObject("WScript.Shell")');
    expect(vbs).toContain('shell.CurrentDirectory = "D:\\Visual Studio Projects\\ouranamail"');
    expect(vbs).toContain('scripts\\launch.mjs');
    expect(vbs).toContain('--no-open');
    expect(vbs).toContain(', 0, False');
  });

  it('generates XML-escaped macOS LaunchAgent plist with KeepAlive and OURANAMAIL_BACKGROUND', async () => {
    const lib = await loadServiceLib();
    const plist = lib.generateMacLaunchAgentPlist({
      nodePath: '/opt/homebrew/bin/node',
      serverDist: '/Users/alex/R&D/ouranamail/apps/server/dist/index.js',
      repoRoot: '/Users/alex/R&D/ouranamail',
      logPath: '/Users/alex/R&D/ouranamail/data/ouranamail.log',
    });
    expect(plist).toContain('<string>com.aicqd.ouranamail</string>');
    expect(plist).toContain('/Users/alex/R&amp;D/ouranamail');
    expect(plist).toContain('<key>OURANAMAIL_BACKGROUND</key>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<key>SuccessfulExit</key>');
  });

  it('generates Linux systemd --user service unit with Restart=on-failure', async () => {
    const lib = await loadServiceLib();
    const unit = lib.generateLinuxSystemdUnit({
      nodePath: '/usr/bin/node',
      serverDist: '/home/alex/ouranamail/apps/server/dist/index.js',
      repoRoot: '/home/alex/ouranamail',
      logPath: '/home/alex/ouranamail/data/ouranamail.log',
    });
    expect(unit).toContain('WorkingDirectory=/home/alex/ouranamail');
    expect(unit).toContain('Environment=OURANAMAIL_BACKGROUND=1');
    expect(unit).toContain('ExecStart="/usr/bin/node" "/home/alex/ouranamail/apps/server/dist/index.js"');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('WantedBy=default.target');
  });
});
