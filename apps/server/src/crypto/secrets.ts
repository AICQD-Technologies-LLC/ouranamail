import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function deriveKey(rawMasterKey: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(rawMasterKey)) {
    return Buffer.from(rawMasterKey, 'hex');
  }
  return crypto.createHash('sha256').update(rawMasterKey, 'utf8').digest();
}

export function getMasterKey(): string {
  const key = process.env.OURANAMAIL_MASTER_KEY;
  if (!key || key.trim().length < 16) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'OURANAMAIL_MASTER_KEY must be set to a strong 32-byte hex key in production.'
      );
    }
    return 'dev-only-ouranamail-fallback-key-change-in-production';
  }
  return key.trim();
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
