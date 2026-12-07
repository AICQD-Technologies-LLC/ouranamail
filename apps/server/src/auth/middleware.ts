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

export function resolveAuthFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  db: OuranaMailDB,
  adminToken?: string
): AuthContext | null {
  const authHeader =
    typeof headers.authorization === 'string' ? headers.authorization : '';
  const xAdmin =
    typeof headers['x-admin-token'] === 'string' ? headers['x-admin-token'] : '';

  const configuredAdmin = (adminToken ?? process.env.OURANAMAIL_ADMIN_TOKEN ?? '').trim();

  // 1. Check Bearer API/MCP token first
  if (authHeader.startsWith('Bearer ')) {
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (configuredAdmin && rawToken === configuredAdmin) {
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
  if (configuredAdmin) {
    if (xAdmin && xAdmin === configuredAdmin) {
      return {
        actor: 'web-ui',
        scopes: [...ALL_SCOPES],
        isAdmin: true,
      };
    }
    return null;
  }

  // 3. Localhost development convenience when OURANAMAIL_ADMIN_TOKEN is blank
  return {
    actor: 'web-ui',
    scopes: [...ALL_SCOPES],
    isAdmin: true,
  };
}

export function createAuthMiddleware(db: OuranaMailDB, adminToken?: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ctx = resolveAuthFromHeaders(req.headers, db, adminToken);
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
