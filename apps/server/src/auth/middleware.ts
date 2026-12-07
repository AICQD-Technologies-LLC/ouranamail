import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import { OuranaMailDB } from '../db/database.js';
import { ALL_SCOPES, TokenScope } from '../types.js';

export interface AuthContext {
  actor: string;
  scopes: TokenScope[];
  isAdmin: boolean;
  tokenId?: string;
}

declare global {
  namespace Express {
    interface Request {
      ouranaAuth?: AuthContext;
    }
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const digestA = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB) && provided.length === expected.length;
}

export function isLoopbackAddress(remoteAddress?: string | null): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

export interface ResolveAuthOptions {
  adminToken?: string;
  remoteAddress?: string | null;
  nodeEnv?: string;
}

/**
 * Authenticates requests strictly via:
 * 1. Authorization: Bearer <adminToken> or Bearer <om_live_scoped_token>
 * 2. X-Admin-Token: <adminToken>
 *
 * There is intentionally NO unauthenticated loopback fallback (prevents default
 * reverse-proxy / nginx proxy_pass bypasses).
 */
export function resolveAuthFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  db: OuranaMailDB,
  options?: ResolveAuthOptions
): AuthContext | null {
  const authHeader =
    typeof headers.authorization === 'string' ? headers.authorization : '';
  const xAdmin =
    typeof headers['x-admin-token'] === 'string' ? headers['x-admin-token'] : '';

  const configuredAdmin = (
    options?.adminToken ??
    process.env.OURANAMAIL_ADMIN_TOKEN ??
    ''
  ).trim();

  // 1. Check Bearer API/MCP token or admin Bearer token
  if (authHeader.startsWith('Bearer ')) {
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (configuredAdmin && timingSafeTokenEqual(rawToken, configuredAdmin)) {
      return {
        actor: 'admin',
        scopes: [...ALL_SCOPES],
        isAdmin: true,
      };
    }
    const tokenRecord = db.verifyApiToken(rawToken);
    if (tokenRecord) {
      return {
        actor: `mcp:${tokenRecord.name}`,
        scopes: tokenRecord.scopes,
        isAdmin: false,
        tokenId: tokenRecord.id,
      };
    }
    return null;
  }

  // 2. Check explicit X-Admin-Token header
  if (configuredAdmin && xAdmin && timingSafeTokenEqual(xAdmin, configuredAdmin)) {
    return {
      actor: 'web-ui',
      scopes: [...ALL_SCOPES],
      isAdmin: true,
    };
  }

  return null;
}

export function createAuthMiddleware(
  db: OuranaMailDB,
  options?: { adminToken?: string; nodeEnv?: string }
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ctx = resolveAuthFromHeaders(req.headers, db, {
      adminToken: options?.adminToken,
      remoteAddress: req.socket?.remoteAddress,
      nodeEnv: options?.nodeEnv,
    });
    if (!ctx) {
      res.status(401).json({
        error: 'Unauthorized. Provide a valid Bearer API token or admin token.',
      });
      return;
    }
    req.ouranaAuth = ctx;
    next();
  };
}

export function requireScope(scope: TokenScope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.ouranaAuth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!req.ouranaAuth.isAdmin && !req.ouranaAuth.scopes.includes(scope)) {
      res.status(403).json({
        error: `Insufficient token scope: requires '${scope}'.`,
        required_scope: scope,
        granted_scopes: req.ouranaAuth.scopes,
      });
      return;
    }
    next();
  };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.ouranaAuth?.isAdmin) {
    res.status(403).json({ error: 'Admin privileges required for this action.' });
    return;
  }
  next();
}
