import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { OutboxStatus } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Reads the package version from apps/server/package.json so /api/health and McpServer
 * always report the single source of truth without hardcoded version strings.
 */
export function getServerVersion(): string {
  const pkgPath = path.resolve(__dirname, '../../package.json');
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version || '0.0.0';
}

/**
 * Resolves the monorepo root relative to this module
 * (works identically from apps/server/src/config/env.ts and apps/server/dist/config/env.js).
 */
export function getRepoRoot(): string {
  return path.resolve(__dirname, '../../../..');
}

/**
 * Loads environment variables from <repoRoot>/.env first, falling back to process.cwd()/.env.
 */
export function loadRepoEnv(repoRoot = getRepoRoot()): { loadedFrom: string | null } {
  const rootEnv = path.join(repoRoot, '.env');
  if (fs.existsSync(rootEnv)) {
    dotenv.config({ path: rootEnv });
    return { loadedFrom: rootEnv };
  }
  const cwdEnv = path.join(process.cwd(), '.env');
  if (fs.existsSync(cwdEnv)) {
    dotenv.config({ path: cwdEnv });
    return { loadedFrom: cwdEnv };
  }
  return { loadedFrom: null };
}

/**
 * Resolves OURANAMAIL_DB_PATH relative to the repository root so both the HTTP server
 * (started in apps/server) and the stdio MCP process share <repo>/data/ouranamail.db.
 */
export function resolveDbPath(
  rawPath = process.env.OURANAMAIL_DB_PATH || './data/ouranamail.db',
  repoRoot = getRepoRoot()
): string {
  const trimmed = rawPath.trim();
  if (trimmed === ':memory:') {
    return ':memory:';
  }
  if (path.isAbsolute(trimmed)) {
    return trimmed;
  }
  return path.resolve(repoRoot, trimmed);
}

/**
 * Resolves the browser-clickable base URL for OuranaMail.
 * Aligns default localhost URLs with the loopback bind host (e.g. 127.0.0.1) so deep links
 * share localStorage admin auth with links opened by scripts/launch.mjs.
 */
export function resolvePublicBaseUrl(explicitPublicUrl?: string): string {
  const configured = (explicitPublicUrl ?? process.env.OURANAMAIL_PUBLIC_URL ?? '').trim();
  const host = (process.env.OURANAMAIL_HOST || '127.0.0.1').trim();
  const port = Number(process.env.PORT || 4545);
  const browseHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;

  if (configured) {
    try {
      const u = new URL(configured);
      if (
        !explicitPublicUrl &&
        u.hostname === 'localhost' &&
        (browseHost === '127.0.0.1' || browseHost === '::1')
      ) {
        u.hostname = browseHost;
        return u.origin;
      }
      return u.origin;
    } catch {
      // Fall through to host:port
    }
  }
  return `http://${browseHost}:${port}`;
}

export function getOutboxViewForStatus(
  status: OutboxStatus
): 'drafts' | 'approvals' | 'scheduled' | 'sent' {
  if (status === 'draft') return 'drafts';
  if (status === 'pending_approval') return 'approvals';
  if (status === 'scheduled' || status === 'sending') return 'scheduled';
  return 'sent';
}

/**
 * Builds a 1-click Web UI deep link that opens OuranaMail directly to the given draft/outbox item.
 * Never embeds admin tokens in the URL.
 */
export function buildOutboxReviewUrl(
  baseUrl: string,
  outboxId: string,
  status: OutboxStatus
): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const view = getOutboxViewForStatus(status);
  return `${cleanBase}/?view=${encodeURIComponent(view)}&outbox=${encodeURIComponent(outboxId)}`;
}

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

/**
 * Returns false on production or non-loopback servers so plain reverse-proxy
 * setups (e.g. nginx proxy_pass without forwarding headers) cannot treat
 * remote HTTP requests as local for filesystem `path` attachments.
 */
export function serverAllowsLocalPathAttachments(opts?: {
  nodeEnv?: string;
  host?: string;
}): boolean {
  const nodeEnv = (opts?.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production') {
    return false;
  }
  const host = (opts?.host ?? process.env.OURANAMAIL_HOST ?? '127.0.0.1')
    .trim()
    .toLowerCase();
  return LOOPBACK_BIND_HOSTS.has(host);
}
