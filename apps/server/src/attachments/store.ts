import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const DEFAULT_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB per file
export const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB total per email
export const MAX_ATTACHMENTS_PER_EMAIL = 10;

export const SAFE_INLINE_PREVIEW_MIMES = new Set<string>([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/plain',
]);

const EXT_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ics': 'text/calendar',
  '.eml': 'message/rfc822',
};

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
]);

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.master-key',
  '.admin-token',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'authorized_keys',
  'known_hosts',
  'ouranamail.db',
  'ouranamail.db-wal',
  'ouranamail.db-shm',
]);

export class AttachmentError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AttachmentError';
    this.status = status;
  }
}

export const AttachmentInputSchema = z
  .object({
    path: z.string().min(1).optional(),
    filename: z.string().min(1).max(255).optional(),
    content_base64: z.string().min(1).optional(),
    content_type: z.string().min(1).max(160).optional(),
  })
  .superRefine((val, ctx) => {
    const hasPath = typeof val.path === 'string' && val.path.trim().length > 0;
    const hasBase64 =
      typeof val.content_base64 === 'string' && val.content_base64.trim().length > 0;
    if (hasPath === hasBase64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of `path` or `content_base64` for each attachment.',
      });
    }
    if (hasBase64 && (!val.filename || val.filename.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '`filename` is required when providing `content_base64`.',
      });
    }
  });

export type AttachmentInput = z.infer<typeof AttachmentInputSchema>;

export interface PreparedAttachment {
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  buffer: Buffer;
}

export interface ResolveAttachmentsOptions {
  isLocalRequest: boolean;
  blockedDirs?: Array<string | null | undefined>;
  allowedRoots?: string[];
  maxAttachmentBytes?: number;
  maxTotalBytes?: number;
  existingCount?: number;
  existingTotalBytes?: number;
}

export function getMaxAttachmentBytes(): number {
  const envVal = Number(process.env.OURANAMAIL_MAX_ATTACHMENT_BYTES);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_MAX_ATTACHMENT_BYTES;
}

export function getMaxTotalAttachmentBytes(): number {
  const envVal = Number(process.env.OURANAMAIL_MAX_TOTAL_ATTACHMENT_BYTES);
  return Number.isFinite(envVal) && envVal > 0
    ? envVal
    : DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES;
}

export function parseConfiguredAttachmentRoots(
  raw = process.env.OURANAMAIL_ATTACHMENT_ROOTS
): string[] {
  if (!raw || !raw.trim()) return [];
  // Split by OS path delimiter (';' on Windows, ':' on POSIX) or comma
  const parts =
    process.platform === 'win32'
      ? raw.split(/[;,]/)
      : raw.split(/[:,]/);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

export function sanitizeFilename(raw: string): string {
  // Handle both POSIX and Windows separators regardless of runtime OS
  const afterSlash = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = afterSlash
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned) return 'attachment.bin';
  if (cleaned.length <= 180) return cleaned;

  const ext = path.extname(cleaned);
  if (ext && ext.length < 24) {
    const base = cleaned.slice(0, 180 - ext.length).trim();
    return `${base || 'attachment'}${ext}`;
  }
  return cleaned.slice(0, 180);
}

export function inferContentType(filename: string, explicit?: string): string {
  if (explicit && explicit.trim()) {
    // Strip any header injection attempts (CR/LF)
    const sanitized = explicit.replace(/[\r\n;].*$/g, '').trim().toLowerCase();
    if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(sanitized)) {
      return sanitized;
    }
  }
  const ext = path.extname(filename).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

export function isPathInsideDir(targetRealPath: string, dirRealPath: string): boolean {
  const normTarget =
    process.platform === 'win32' ? targetRealPath.toLowerCase() : targetRealPath;
  const normDir = process.platform === 'win32' ? dirRealPath.toLowerCase() : dirRealPath;
  const rel = path.relative(normDir, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSensitiveRealPath(
  realPath: string,
  blockedDirs: Array<string | null | undefined>
): boolean {
  const base = path.basename(realPath).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith('.env.')) {
    return true;
  }

  const segments = realPath.split(/[\\/]+/).map((s) => s.toLowerCase());
  for (const seg of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return true;
    }
  }

  for (const dir of blockedDirs) {
    if (!dir) continue;
    try {
      const realDir = fs.realpathSync(dir);
      if (isPathInsideDir(realPath, realDir)) {
        return true;
      }
    } catch {
      const resolvedDir = path.resolve(dir);
      if (isPathInsideDir(realPath, resolvedDir)) {
        return true;
      }
    }
  }

  return false;
}

function decodeStrictBase64(raw: string): Buffer {
  // Strip optional data URI prefix (e.g. data:application/pdf;base64,...)
  const trimmed = raw.trim();
  const payload = trimmed.startsWith('data:')
    ? trimmed.slice(trimmed.indexOf(',') + 1)
    : trimmed;
  const compact = payload.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new AttachmentError(400, 'Invalid base64 encoding in attachment content_base64.');
  }
  return Buffer.from(compact, 'base64');
}

export function prepareAttachments(
  inputs: AttachmentInput[],
  options: ResolveAttachmentsOptions
): PreparedAttachment[] {
  if (!inputs.length) return [];

  const maxAttachmentBytes = options.maxAttachmentBytes ?? getMaxAttachmentBytes();
  const maxTotalBytes = options.maxTotalBytes ?? getMaxTotalAttachmentBytes();
  const existingCount = options.existingCount ?? 0;
  const existingTotalBytes = options.existingTotalBytes ?? 0;

  if (existingCount + inputs.length > MAX_ATTACHMENTS_PER_EMAIL) {
    throw new AttachmentError(
      400,
      `Too many attachments: maximum is ${MAX_ATTACHMENTS_PER_EMAIL} per email.`
    );
  }

  const allowedRoots = options.allowedRoots ?? parseConfiguredAttachmentRoots();
  const blockedDirs = options.blockedDirs ?? [];
  const prepared: PreparedAttachment[] = [];
  let runningTotalBytes = existingTotalBytes;

  for (const input of inputs) {
    let buffer: Buffer;
    let rawFilename: string;

    if (input.path && input.path.trim().length > 0) {
      if (!options.isLocalRequest && allowedRoots.length === 0) {
        throw new AttachmentError(
          403,
          'Local file path attachments are restricted to local/loopback requests. Provide content_base64 instead.'
        );
      }

      const requestedPath = input.path.trim();
      let realPath: string;
      try {
        realPath = fs.realpathSync(requestedPath);
      } catch {
        throw new AttachmentError(400, `Attachment file not found: '${requestedPath}'.`);
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(realPath);
      } catch {
        throw new AttachmentError(400, `Cannot inspect attachment file: '${requestedPath}'.`);
      }

      if (!stat.isFile()) {
        throw new AttachmentError(400, `Attachment path is not a regular file: '${requestedPath}'.`);
      }

      if (isSensitiveRealPath(realPath, blockedDirs)) {
        throw new AttachmentError(
          403,
          `Refusing to attach sensitive or internal file: '${path.basename(realPath)}'.`
        );
      }

      if (allowedRoots.length > 0) {
        let insideAllowed = false;
        for (const root of allowedRoots) {
          try {
            const realRoot = fs.realpathSync(root);
            if (isPathInsideDir(realPath, realRoot)) {
              insideAllowed = true;
              break;
            }
          } catch {
            // Skip non-existent configured root
          }
        }
        if (!insideAllowed) {
          throw new AttachmentError(
            403,
            `Attachment path '${requestedPath}' is outside OURANAMAIL_ATTACHMENT_ROOTS.`
          );
        }
      }

      if (stat.size > maxAttachmentBytes) {
        throw new AttachmentError(
          413,
          `Attachment '${path.basename(realPath)}' (${stat.size} bytes) exceeds maximum size of ${maxAttachmentBytes} bytes.`
        );
      }

      if (runningTotalBytes + stat.size > maxTotalBytes) {
        throw new AttachmentError(
          413,
          `Total attachment size exceeds maximum limit of ${maxTotalBytes} bytes per email.`
        );
      }

      buffer = fs.readFileSync(realPath);
      rawFilename = input.filename?.trim() || path.basename(realPath);
    } else if (input.content_base64 && input.content_base64.trim().length > 0) {
      buffer = decodeStrictBase64(input.content_base64);
      if (buffer.length > maxAttachmentBytes) {
        throw new AttachmentError(
          413,
          `Attachment '${input.filename ?? 'file'}' (${buffer.length} bytes) exceeds maximum size of ${maxAttachmentBytes} bytes.`
        );
      }
      if (runningTotalBytes + buffer.length > maxTotalBytes) {
        throw new AttachmentError(
          413,
          `Total attachment size exceeds maximum limit of ${maxTotalBytes} bytes per email.`
        );
      }
      rawFilename = input.filename?.trim() || 'attachment.bin';
    } else {
      throw new AttachmentError(400, 'Each attachment must specify either path or content_base64.');
    }

    const filename = sanitizeFilename(rawFilename);
    const content_type = inferContentType(filename, input.content_type);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    runningTotalBytes += buffer.length;
    prepared.push({
      filename,
      content_type,
      size_bytes: buffer.length,
      sha256,
      buffer,
    });
  }

  return prepared;
}

export function writeAttachmentFile(
  attachmentsRootDir: string,
  outboxId: string,
  attachmentId: string,
  safeFilename: string,
  buffer: Buffer
): string {
  const itemDir = path.join(attachmentsRootDir, outboxId);
  fs.mkdirSync(itemDir, { recursive: true });
  const diskPath = path.join(itemDir, `${attachmentId}_${safeFilename}`);
  fs.writeFileSync(diskPath, buffer, { mode: 0o600 });
  return diskPath;
}

export function removeAttachmentFile(storagePath: string): void {
  try {
    fs.unlinkSync(storagePath);
  } catch {
    // Ignore ENOENT
  }
  // Remove empty parent outbox directory if no files remain
  try {
    const parent = path.dirname(storagePath);
    const remaining = fs.readdirSync(parent);
    if (remaining.length === 0) {
      fs.rmdirSync(parent);
    }
  } catch {
    // Ignore cleanup errors
  }
}

export function removeOutboxAttachmentsDir(
  attachmentsRootDir: string,
  outboxId: string
): void {
  const itemDir = path.join(attachmentsRootDir, outboxId);
  try {
    fs.rmSync(itemDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export function buildContentDisposition(filename: string, inline: boolean): string {
  const safeAscii = filename.replace(/["\\\r\n]/g, '_');
  const encoded = encodeURIComponent(filename);
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}
