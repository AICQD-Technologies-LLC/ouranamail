import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { resolveAuthFromHeaders } from './auth/middleware.js';
import { OuranaMailDB } from './db/database.js';
import { ImapSmtpMailEngine, MailEngine } from './mail/engine.js';
import { createOuranaMailMcpServer } from './mcp/server.js';
import { createApiRouter } from './routes/api.js';
import { ScheduleSendWorker } from './scheduler/worker.js';

export interface AppInstance {
  app: express.Express;
  db: OuranaMailDB;
  mailEngine: MailEngine;
  scheduler: ScheduleSendWorker;
}

export function createApp(options?: {
  dbPath?: string;
  mailEngine?: MailEngine;
  adminToken?: string;
  schedulerIntervalMs?: number;
  webDistPath?: string;
}): AppInstance {
  const dbPath = options?.dbPath ?? process.env.OURANAMAIL_DB_PATH ?? './data/ouranamail.db';
  const db = new OuranaMailDB(dbPath);
  const mailEngine = options?.mailEngine ?? new ImapSmtpMailEngine(db);
  const scheduler = new ScheduleSendWorker(
    db,
    mailEngine,
    options?.schedulerIntervalMs ??
      Number(process.env.OURANAMAIL_SCHEDULER_INTERVAL_MS || 15_000)
  );

  const app = express();
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));

  // REST API
  app.use(
    '/api',
    createApiRouter({
      db,
      mailEngine,
      scheduler,
      adminToken: options?.adminToken,
    })
  );

  // Universal MCP Streamable HTTP endpoint (stateless per-request for maximum client compatibility)
  app.post('/mcp', async (req, res) => {
    const auth = resolveAuthFromHeaders(req.headers, db, options?.adminToken);
    if (!auth) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: provide a valid Authorization: Bearer om_live_... token.',
        },
        id: null,
      });
      return;
    }

    const server = createOuranaMailMcpServer({ db, mailEngine, scheduler, auth });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP server error',
          },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', (_req, res) => {
    res.status(405).json({
      error: 'Use HTTP POST /mcp with JSON-RPC (Streamable HTTP MCP transport).',
    });
  });

  // Serve built React frontend in production / Docker
  const webDist =
    options?.webDistPath ?? path.resolve(process.cwd(), '../web/dist');
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    app.use(express.static(webDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/mcp')) {
        next();
        return;
      }
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  return { app, db, mailEngine, scheduler };
}
