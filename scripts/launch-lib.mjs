import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BUILD_STAMP_FILENAME = '.ouranamail-build.json';

/**
 * Lightweight zero-dependency `.env` parser (uses only Node built-ins so the
 * launcher works on fresh installs before `node_modules` exists).
 *
 * - Parses KEY=VALUE lines (optional leading `export `)
 * - Ignores blank lines and `#` comment lines
 * - Strips optional matching surrounding single or double quotes
 * - Trims whitespace; empty value (`KEY=`) yields `""`
 */
export function parseEnvContent(text) {
  const result = {};
  if (typeof text !== 'string' || !text) return result;
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = normalized.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (value.length === 0) {
      result[key] = '';
      continue;
    }

    const first = value[0];
    const last = value[value.length - 1];
    if (value.length >= 2 && first === '"' && last === '"') {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (value.length >= 2 && first === "'" && last === "'") {
      value = value.slice(1, -1);
    } else {
      // Strip inline comment preceded by whitespace on unquoted values
      const commentMatch = value.match(/\s+#.*$/);
      if (commentMatch && typeof commentMatch.index === 'number') {
        value = value.slice(0, commentMatch.index).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

export function readParsedEnvFile(repoRoot) {
  const envPath = path.join(repoRoot, '.env');
  if (!fs.existsSync(envPath)) return {};
  return parseEnvContent(fs.readFileSync(envPath, 'utf8'));
}

export function readPortFromEnvFile(repoRoot, env = process.env) {
  const envPort = env.PORT?.trim();
  if (envPort && /^\d+$/.test(envPort)) return Number(envPort);
  const parsed = readParsedEnvFile(repoRoot);
  const filePort = parsed.PORT?.trim();
  if (filePort && /^\d+$/.test(filePort)) return Number(filePort);
  return 4545;
}

export function readHostFromEnvFile(repoRoot, env = process.env) {
  const envHost = env.OURANAMAIL_HOST?.trim();
  if (envHost) return envHost;
  const parsed = readParsedEnvFile(repoRoot);
  const fileHost = parsed.OURANAMAIL_HOST?.trim();
  if (fileHost) return fileHost;
  return '127.0.0.1';
}

export function readAdminTokenForBrowser(repoRoot, env = process.env) {
  const envTok = env.OURANAMAIL_ADMIN_TOKEN?.trim();
  if (envTok) return envTok;
  const parsed = readParsedEnvFile(repoRoot);
  const fileEnvTok = parsed.OURANAMAIL_ADMIN_TOKEN?.trim();
  if (fileEnvTok) return fileEnvTok;
  const tokenFile = path.join(repoRoot, 'data', '.admin-token');
  if (fs.existsSync(tokenFile)) {
    const stored = fs.readFileSync(tokenFile, 'utf8').trim();
    if (stored) return stored;
  }
  return null;
}

function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return '';
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function collectFilesRecursive(dir, out) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

/**
 * Computes a deterministic build stamp over package.json version, package-lock.json,
 * and all source/config inputs under apps/<pkg>/src, apps/<pkg>/package.json,
 * apps/<pkg>/tsconfig*.json, and apps/web/index.html.
 */
export function computeBuildStamp(repoRoot) {
  const rootPkgPath = path.join(repoRoot, 'package.json');
  const rootPkg = fs.existsSync(rootPkgPath)
    ? JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    : {};
  const version = typeof rootPkg.version === 'string' ? rootPkg.version : '0.0.0';
  const lockHash = sha256File(path.join(repoRoot, 'package-lock.json'));

  const trackedFiles = [];
  const appsDir = path.join(repoRoot, 'apps');
  if (fs.existsSync(appsDir)) {
    const appDirs = fs
      .readdirSync(appsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    for (const appName of appDirs) {
      const appPath = path.join(appsDir, appName);
      collectFilesRecursive(path.join(appPath, 'src'), trackedFiles);

      const pkgFile = path.join(appPath, 'package.json');
      if (fs.existsSync(pkgFile)) trackedFiles.push(pkgFile);

      const rootFiles = fs.readdirSync(appPath, { withFileTypes: true });
      for (const rf of rootFiles) {
        if (rf.isFile() && /^tsconfig.*\.json$/i.test(rf.name)) {
          trackedFiles.push(path.join(appPath, rf.name));
        }
      }
    }
  }

  const webIndex = path.join(repoRoot, 'apps', 'web', 'index.html');
  if (fs.existsSync(webIndex)) trackedFiles.push(webIndex);

  const uniqueSorted = Array.from(new Set(trackedFiles)).sort((a, b) =>
    path.relative(repoRoot, a).replace(/\\/g, '/').localeCompare(
      path.relative(repoRoot, b).replace(/\\/g, '/')
    )
  );

  const hasher = crypto.createHash('sha256');
  for (const absPath of uniqueSorted) {
    const relPosix = path.relative(repoRoot, absPath).replace(/\\/g, '/');
    hasher.update(relPosix, 'utf8');
    hasher.update('\0');
    hasher.update(fs.readFileSync(absPath));
    hasher.update('\0');
  }

  return {
    version,
    lockHash,
    sourceHash: hasher.digest('hex'),
  };
}

export function readBuildStamp(repoRoot) {
  const stampPath = path.join(repoRoot, BUILD_STAMP_FILENAME);
  if (!fs.existsSync(stampPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(stampPath, 'utf8'));
  } catch {
    return null;
  }
}

export function writeBuildStamp(repoRoot, stamp) {
  const stampPath = path.join(repoRoot, BUILD_STAMP_FILENAME);
  fs.writeFileSync(stampPath, JSON.stringify(stamp, null, 2) + '\n', 'utf8');
}

export function decideLaunchActions(repoRoot) {
  const current = computeBuildStamp(repoRoot);
  const existing = readBuildStamp(repoRoot);

  const hasNodeModules = fs.existsSync(path.join(repoRoot, 'node_modules'));
  const hasServerDist = fs.existsSync(path.join(repoRoot, 'apps', 'server', 'dist', 'index.js'));
  const hasWebDist = fs.existsSync(path.join(repoRoot, 'apps', 'web', 'dist', 'index.html'));

  const reasons = [];
  let needsInstall = false;
  let needsBuild = false;

  if (!hasNodeModules) {
    needsInstall = true;
    reasons.push('node_modules missing');
  } else if (!existing || existing.lockHash !== current.lockHash) {
    needsInstall = true;
    reasons.push('package-lock.json changed');
  }

  if (needsInstall) {
    needsBuild = true;
  }
  if (!hasServerDist || !hasWebDist) {
    needsBuild = true;
    reasons.push('dist build output missing');
  }
  if (!existing || existing.version !== current.version) {
    needsBuild = true;
    reasons.push('package version changed');
  }
  if (!existing || existing.sourceHash !== current.sourceHash) {
    needsBuild = true;
    reasons.push('source files changed');
  }

  return {
    needsInstall,
    needsBuild,
    reasons,
    stamp: current,
  };
}
