import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getRepoRoot } from '../config/env.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export const ENV_EXAMPLE_PLACEHOLDER_KEY =
  'dev-only-change-me-in-production-use-32-byte-hex';

let cachedDevKey: string | null = null;
let warnedDevKey = false;

export function isValidHex64(value: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(value);
}

function deriveKey(rawMasterKey: string): Buffer {
  if (isValidHex64(rawMasterKey)) {
    return Buffer.from(rawMasterKey, 'hex');
  }
  return crypto.createHash('sha256').update(rawMasterKey, 'utf8').digest();
}

export function resetDevMasterKeyCacheForTests(): void {
  cachedDevKey = null;
  warnedDevKey = false;
}

export function getMasterKey(options?: {
  env?: NodeJS.ProcessEnv;
  keyFilePath?: string;
}): string {
  const env = options?.env ?? process.env;
  const isProd = env.NODE_ENV === 'production';
  const raw = env.OURANAMAIL_MASTER_KEY?.trim() ?? '';

  if (isProd) {
    if (!raw || raw === ENV_EXAMPLE_PLACEHOLDER_KEY || !isValidHex64(raw)) {
      throw new Error(
        'OURANAMAIL_MASTER_KEY must be set to a 64-character hex string (32 random bytes) in production and must not equal the .env.example placeholder. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
      );
    }
    return raw;
  }

  if (raw && raw !== ENV_EXAMPLE_PLACEHOLDER_KEY && raw.length >= 16) {
    return raw;
  }

  // Development mode: persist a random 32-byte hex key to <repo>/data/.master-key (mode 0600)
  const keyFile =
    options?.keyFilePath ?? path.join(getRepoRoot(), 'data', '.master-key');

  if (!options?.keyFilePath && cachedDevKey) {
    return cachedDevKey;
  }

  if (fs.existsSync(keyFile)) {
    const existing = fs.readFileSync(keyFile, 'utf8').trim();
    if (isValidHex64(existing)) {
      if (!options?.keyFilePath) cachedDevKey = existing;
      return existing;
    }
  }

  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(keyFile, 0o600);
  } catch {
    // chmod may be a no-op on Windows filesystems
  }

  if (!warnedDevKey || options?.keyFilePath) {
    warnedDevKey = true;
    console.warn(
      `[OuranaMail] OURANAMAIL_MASTER_KEY not configured for development. Auto-generated persistent key at ${keyFile}. Set a 64-hex-char OURANAMAIL_MASTER_KEY in .env before deploying to production.`
    );
  }

  if (!options?.keyFilePath) cachedDevKey = generated;
  return generated;
}

export function encryptSecret(plaintext: string, rawKey = getMasterKey()): string {
  const key = deriveKey(rawKey);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string, rawKey = getMasterKey()): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret payload format.');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const key = deriveKey(rawKey);
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(ivHex, 'hex'),
    { authTagLength: AUTH_TAG_LENGTH }
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateApiToken(): {
  token: string;
  prefix: string;
  hash: string;
} {
  const raw = crypto.randomBytes(24).toString('base64url');
  const token = `om_live_${raw}`;
  const prefix = token.slice(0, 14);
  return { token, prefix, hash: hashApiToken(token) };
}

export function getOrCreateAdminToken(options?: {
  env?: NodeJS.ProcessEnv;
  tokenFilePath?: string;
}): {
  token: string;
  source: 'env' | 'file' | 'generated';
  filePath?: string;
} {
  const env = options?.env ?? process.env;
  const fromEnv = (env.OURANAMAIL_ADMIN_TOKEN || '').trim();
  if (fromEnv) {
    return { token: fromEnv, source: 'env' };
  }

  if (env.NODE_ENV === 'production') {
    throw new Error(
      'OURANAMAIL_ADMIN_TOKEN must be set when NODE_ENV=production. Refusing to start with open authentication.'
    );
  }

  const tokenFile =
    options?.tokenFilePath ?? path.join(getRepoRoot(), 'data', '.admin-token');

  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 16) {
      return { token: existing, source: 'file', filePath: tokenFile };
    }
  }

  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const generated = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {
    // chmod may be a no-op on Windows filesystems
  }

  return { token: generated, source: 'generated', filePath: tokenFile };
}
