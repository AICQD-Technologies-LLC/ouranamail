import { loadRepoEnv, resolveDbPath } from './config/env.js';
import { isLoopbackBindHost } from './auth/middleware.js';
import { getMasterKey, getOrCreateAdminToken } from './crypto/secrets.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const { app, scheduler } = createApp({
  dbPath: resolveDbPath(),
  adminToken: resolvedAdmin.token,
  webDistPath: path.resolve(__dirname, '../../web/dist'),
});

scheduler.start();

app.listen(port, host, () => {
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  console.log(`OuranaMail server running on http://${host}:${port}`);
  console.log(`  REST API : http://${host}:${port}/api/health`);
  console.log(`  MCP HTTP : http://${host}:${port}/mcp`);
  if (resolvedAdmin.source === 'generated') {
    console.log(`  Admin token auto-generated and saved to ${resolvedAdmin.filePath}`);
    console.log(
      `  Local sign-in link: http://${displayHost}:${port}/#token=${encodeURIComponent(
        resolvedAdmin.token
      )}`
    );
  } else if (resolvedAdmin.source === 'file') {
    console.log(`  Admin token loaded from ${resolvedAdmin.filePath}`);
    console.log(
      `  Local sign-in link: http://${displayHost}:${port}/#token=${encodeURIComponent(
        resolvedAdmin.token
      )}`
    );
  }
});
