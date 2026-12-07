import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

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
