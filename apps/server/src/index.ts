import { loadRepoEnv, resolveDbPath } from './config/env.js';
import { getMasterKey } from './crypto/secrets.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

// Load <repoRoot>/.env before reading any configuration
loadRepoEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4545);
const host = (process.env.OURANAMAIL_HOST || '127.0.0.1').trim();
const isProd = process.env.NODE_ENV === 'production';

// Production startup gates: refuse open auth or weak/placeholder master key
if (isProd && !(process.env.OURANAMAIL_ADMIN_TOKEN || '').trim()) {
  throw new Error(
    'OURANAMAIL_ADMIN_TOKEN must be set when NODE_ENV=production. Refusing to start with open authentication.'
  );
}
getMasterKey();

const { app, scheduler } = createApp({
  dbPath: resolveDbPath(),
  webDistPath: path.resolve(__dirname, '../../web/dist'),
});

scheduler.start();

app.listen(port, host, () => {
  console.log(`OuranaMail server running on http://${host}:${port}`);
  console.log(`  REST API : http://${host}:${port}/api/health`);
  console.log(`  MCP HTTP : http://${host}:${port}/mcp`);
});
