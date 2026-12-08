import { loadRepoEnv, resolveDbPath, resolvePublicBaseUrl } from '../config/env.js';
import { getMasterKey } from '../crypto/secrets.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { OuranaMailDB } from '../db/database.js';
import { ImapSmtpMailEngine } from '../mail/engine.js';
import { ScheduleSendWorker } from '../scheduler/worker.js';
import { createOuranaMailMcpServer } from './server.js';
import { ALL_SCOPES } from '../types.js';

loadRepoEnv();

async function main() {
  getMasterKey();
  const dbPath = resolveDbPath();
  const db = new OuranaMailDB(dbPath);
  const mailEngine = new ImapSmtpMailEngine(db);
  const scheduler = new ScheduleSendWorker(db, mailEngine);

  const tokenEnv = process.env.OURANAMAIL_MCP_TOKEN?.trim();
  let auth;
  if (tokenEnv) {
    const verified = db.verifyApiToken(tokenEnv);
    if (!verified) {
      console.error('Invalid or revoked OURANAMAIL_MCP_TOKEN.');
      process.exit(1);
    }
    auth = {
      actor: `mcp:${verified.name}`,
      scopes: verified.scopes,
      isAdmin: false,
      tokenId: verified.id,
    };
  } else {
    // Local stdio mode without token defaults to safe human-in-the-loop scopes (no auto-send)
    auth = {
      actor: 'mcp:local-stdio',
      scopes: ['mail.read', 'mail.draft', 'mail.schedule'] as (typeof ALL_SCOPES)[number][],
      isAdmin: false,
    };
  }

  const server = createOuranaMailMcpServer({
    db,
    mailEngine,
    scheduler,
    auth,
    isLocalTransport: true,
    publicUrl: resolvePublicBaseUrl(),
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('OuranaMail stdio MCP server failed:', err);
  process.exit(1);
});
