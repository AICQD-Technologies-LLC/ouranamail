import fs from 'node:fs';
import path from 'node:path';
import express, { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isLoopbackAddress, resolveAuthFromHeaders } from './auth/middleware.js';
import { resolveDbPath, serverAllowsLocalPathAttachments } from './config/env.js';
import { OuranaMailDB } from './db/database.js';
import { ImapSmtpMailEngine, MailEngine } from './mail/engine.js';
import { createOuranaMailMcpServer } from './mcp/server.js';
import { createApiRouter, PairingOptions, SystemControls } from './routes/api.js';
import { ScheduleSendWorker } from './scheduler/worker.js';

export interface AppInstance {
  app: express.Express;
  db: OuranaMailDB;
  mailEngine: MailEngine;
  scheduler: ScheduleSendWorker;
}

function extractHostName(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return null;
    return trimmed.slice(0, end + 1);
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
}

function parsePublicUrl(rawUrl: string): { origin: string; hostname: string } | null {
  try {
    const u = new URL(rawUrl);
    return {
      origin: u.origin.toLowerCase(),
      hostname: u.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function createApp(options?: {
  dbPath?: string;
  mailEngine?: MailEngine;
  adminToken?: string;
  nodeEnv?: string;
  host?: string;
  publicUrl?: string;
  schedulerIntervalMs?: number;
  webDistPath?: string;
  system?: Partial<SystemControls>;
  pairing?: PairingOptions;
}): AppInstance {
  const dbPath = resolveDbPath(options?.dbPath);
  const db = new OuranaMailDB(dbPath);
  const mailEngine = options?.mailEngine ?? new ImapSmtpMailEngine(db);
  const scheduler = new ScheduleSendWorker(
    db,
    mailEngine,
    options?.schedulerIntervalMs ??
      Number(process.env.OURANAMAIL_SCHEDULER_INTERVAL_MS || 15_000)
  );

  const publicUrlStr =
    options?.publicUrl ?? process.env.OURANAMAIL_PUBLIC_URL ?? 'http://localhost:4545';
  const parsedPublic = parsePublicUrl(publicUrlStr);

  const allowedHosts = new Set<string>(['localhost', '127.0.0.1', '[::1]', '::1']);
  if (parsedPublic?.hostname) {
    allowedHosts.add(parsedPublic.hostname);
  }

  const staticAllowedOrigins = new Set<string>([
    'http://localhost:5175',
    'http://127.0.0.1:5175',
  ]);
  if (parsedPublic?.origin) {
    staticAllowedOrigins.add(parsedPublic.origin);
  }

  const app = express();
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );

  // 1. DNS-rebinding protection: validate Host header
  app.use((req, res, next) => {
    const hostname = extractHostName(req.headers.host);
    if (!hostname || !allowedHosts.has(hostname)) {
      res.status(403).json({
        error: 'Forbidden: Host header is not in the allow-list.',
      });
      return;
    }
    next();
  });

  // 2. Strict Origin / CORS allow-list (replaces wide-open cors())
  app.use((req, res, next) => {
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim() !== '') {
      const normalizedOrigin = originHeader.trim().toLowerCase();
      const host = (req.headers.host ?? '').trim().toLowerCase();
      const isSameOrigin =
        Boolean(host) &&
        (normalizedOrigin === `http://${host}` || normalizedOrigin === `https://${host}`);
      const isAllowed = isSameOrigin || staticAllowedOrigins.has(normalizedOrigin);

      if (!isAllowed) {
        // Emit NO CORS headers and reject /api and /mcp outright with 403
        if (req.path.startsWith('/api') || req.path.startsWith('/mcp')) {
          res.status(403).json({
            error: 'Forbidden: Origin header is not in the allow-list.',
          });
          return;
        }
        next();
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Admin-Token, Accept, Mcp-Session-Id'
      );

      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: '35mb' }));

  // REST API
  app.use(
    '/api',
    createApiRouter({
      db,
      mailEngine,
      scheduler,
      adminToken: options?.adminToken,
      nodeEnv: options?.nodeEnv,
      host: options?.host,
      publicUrl: options?.publicUrl,
      system: options?.system,
      pairing: options?.pairing,
    })
  );

  // Universal MCP Streamable HTTP endpoint (stateless per-request for maximum client compatibility)
  app.post('/mcp', async (req, res, next) => {
    try {
      const auth = resolveAuthFromHeaders(req.headers, db, {
        adminToken: options?.adminToken,
        remoteAddress: req.socket?.remoteAddress,
        nodeEnv: options?.nodeEnv,
      });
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

      const isLocalTransport =
        serverAllowsLocalPathAttachments({
          nodeEnv: options?.nodeEnv,
          host: options?.host,
        }) &&
        isLoopbackAddress(req.socket?.remoteAddress) &&
        !req.headers['x-forwarded-for'] &&
        !req.headers.forwarded;

      const server = createOuranaMailMcpServer({
        db,
        mailEngine,
        scheduler,
        auth,
        isLocalTransport,
        publicUrl: options?.publicUrl,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on('close', () => {
        void transport.close();
        void server.close();
      });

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
        return;
      }
      next(err);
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

  // Final JSON 500 error-handling middleware
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const isProd = (options?.nodeEnv ?? process.env.NODE_ENV) === 'production';
    const message = err instanceof Error ? err.message : 'Internal server error';
    if (!res.headersSent) {
      res.status(500).json({
        error: isProd ? 'Internal server error' : message,
      });
    }
  });

  return { app, db, mailEngine, scheduler };
}
