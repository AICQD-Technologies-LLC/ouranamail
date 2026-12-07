import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const children = [
  spawn(npmCmd, ['--workspace', '@ouranamail/server', 'run', 'dev'], {
    stdio: 'inherit',
    shell: isWin,
  }),
  spawn(npmCmd, ['--workspace', '@ouranamail/web', 'run', 'dev'], {
    stdio: 'inherit',
    shell: isWin,
  }),
];

function shutdown() {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
