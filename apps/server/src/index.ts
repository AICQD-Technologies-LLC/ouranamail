import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRepoRoot, loadRepoEnv, resolveDbPath } from './config/env.js';
import { isLoopbackBindHost } from './auth/middleware.js';
import { getMasterKey, getOrCreateAdminToken } from './crypto/secrets.js';
import { createApp } from './app.js';

// Load <repoRoot>/.env before reading any configuration
loadRepoEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4545);
const host = (process.env.OURANAMAIL_HOST || '127.0.0.1').trim();
const isProd = process.env.NODE_ENV === 'production';
const explicitAdminToken = (process.env.OURANAMAIL_ADMIN_TOKEN || '').trim();

// Startup security gates: refuse open auth in production OR on any non-loopback bind host
if (isProd && !explicitAdminToken) {
  throw new Error(
    'OURANAMAIL_ADMIN_TOKEN must be set when NODE_ENV=production. Refusing to start with open authentication.'
  );
}
if (!isLoopbackBindHost(host) && !explicitAdminToken) {
  throw new Error(
    `OURANAMAIL_ADMIN_TOKEN must be set when OURANAMAIL_HOST ('${host}') is not a loopback address. Refusing to start with open authentication.`
  );
}

getMasterKey();
const resolvedAdmin = getOrCreateAdminToken();
const instanceNonce =
  (process.env.OURANAMAIL_INSTANCE_NONCE || '').trim() ||
  crypto.randomBytes(16).toString('hex');
const startedAt = new Date().toISOString();

let shutdownHandler: (signal: string) => void = () => {
  process.exit(0);
};

const supervised = process.env.OURANAMAIL_SUPERVISED === '1';

const { app, scheduler } = createApp({
  dbPath: resolveDbPath(),
  adminToken: resolvedAdmin.token,
  host,
  webDistPath: path.resolve(__dirname, '../../web/dist'),
  system: {
    instanceNonce,
    startedAt,
    supervised,
    getSupervisorPid: () => (supervised && process.connected ? process.ppid : null),
    repoRoot: getRepoRoot(),
    onShutdown: () => shutdownHandler('API /api/system/shutdown'),
  },
});

scheduler.start();

const isBackground = process.env.OURANAMAIL_BACKGROUND === '1';

const server = app.listen(port, host, () => {
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  console.log(`OuranaMail server running on http://${host}:${port}`);
  console.log(`  REST API : http://${host}:${port}/api/health`);
  console.log(`  MCP HTTP : http://${host}:${port}/mcp`);
  if (resolvedAdmin.source === 'generated') {
    console.log(`  Admin token auto-generated and saved to ${resolvedAdmin.filePath}`);
    if (!isBackground) {
      console.log(
        `  Local sign-in link: http://${displayHost}:${port}/#token=${encodeURIComponent(
          resolvedAdmin.token
        )}`
      );
    }
  } else if (resolvedAdmin.source === 'file') {
    console.log(`  Admin token loaded from ${resolvedAdmin.filePath}`);
    if (!isBackground) {
      console.log(
        `  Local sign-in link: http://${displayHost}:${port}/#token=${encodeURIComponent(
          resolvedAdmin.token
        )}`
      );
    }
  }
});

let shuttingDown = false;
function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[OuranaMail] Received ${signal}, shutting down cleanly...`);
  scheduler.stop();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
shutdownHandler = gracefulShutdown;

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
if (supervised) {
  process.on('disconnect', () => gracefulShutdown('supervisor-disconnected'));
}
