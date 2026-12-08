import {
  AttachmentUploadInput,
  AuditLogRecord,
  AutostartStatus,
  HealthInfo,
  MessageRecord,
  OutboxAttachment,
  OutboxRecord,
  PublicAccount,
  PublicApiToken,
  PublicPairingRequest,
  TokenScope,
} from '../types';

const ADMIN_TOKEN_KEY = 'ouranamail_admin_token';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function getStoredAdminToken(): string | null {
  try {
    const val = window.localStorage.getItem(ADMIN_TOKEN_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function setStoredAdminToken(token: string): void {
  try {
    window.localStorage.setItem(ADMIN_TOKEN_KEY, token.trim());
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function clearStoredAdminToken(): void {
  try {
    window.localStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    // Ignore storage errors
  }
}

function getHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const adminToken = getStoredAdminToken();
  if (adminToken) {
    headers['X-Admin-Token'] = adminToken;
  }
  return headers;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...getHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      data.error || `Request failed (${res.status})`,
      res.status,
      typeof data.code === 'string' ? data.code : undefined
    );
  }
  return data as T;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function fileToBase64Attachment(file: File): Promise<AttachmentUploadInput> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
      resolve({
        filename: file.name,
        content_base64: base64,
        content_type: file.type || undefined,
      });
    };
    reader.onerror = () => reject(new Error(`Failed to read file '${file.name}'`));
    reader.readAsDataURL(file);
  });
}

export const api = {
  health: () => request<HealthInfo>('/api/health'),

  listAccounts: () => request<{ accounts: PublicAccount[] }>('/api/accounts'),
  createAccount: (payload: {
    label: string;
    display_name: string;
    email: string;
    imap_host: string;
    imap_port: number;
    imap_secure: boolean;
    smtp_host: string;
    smtp_port: number;
    smtp_secure: boolean;
    username: string;
    password: string;
  }) =>
    request<{ account: PublicAccount }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testAccount: (id: string) =>
    request<{ ok: boolean; imap: string; smtp: string }>(`/api/accounts/${id}/test`, {
      method: 'POST',
    }),
  syncAccount: (id: string) =>
    request<{ ok: boolean; synced: number }>(`/api/accounts/${id}/sync`, {
      method: 'POST',
    }),
  deleteAccount: (id: string) =>
    request<{ ok: boolean }>(`/api/accounts/${id}`, { method: 'DELETE' }),

  listMessages: (params?: { account_id?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.account_id) qs.set('account_id', params.account_id);
    if (params?.q) qs.set('q', params.q);
    return request<{ messages: MessageRecord[] }>(`/api/messages?${qs.toString()}`);
  },
  markRead: (id: string, is_read: boolean) =>
    request<{ ok: boolean }>(`/api/messages/${id}/read`, {
      method: 'PATCH',
      body: JSON.stringify({ is_read }),
    }),

  listOutbox: (params?: { account_id?: string; status?: string }) => {
    const qs = new URLSearchParams();
    if (params?.account_id) qs.set('account_id', params.account_id);
    if (params?.status) qs.set('status', params.status);
    return request<{ items: OutboxRecord[] }>(`/api/outbox?${qs.toString()}`);
  },
  createOutbox: (payload: {
    account_id: string;
    to_addr: string;
    cc_addr?: string;
    bcc_addr?: string;
    subject: string;
    body_text: string;
    mode: 'draft' | 'propose' | 'schedule' | 'send_now';
    scheduled_for?: string | null;
    timezone?: string;
    attachments?: AttachmentUploadInput[];
  }) =>
    request<{ item: OutboxRecord }>('/api/outbox', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  addOutboxAttachments: (outboxId: string, attachments: AttachmentUploadInput[]) =>
    request<{ attachments: OutboxAttachment[]; item: OutboxRecord }>(
      `/api/outbox/${outboxId}/attachments`,
      {
        method: 'POST',
        body: JSON.stringify({ attachments }),
      }
    ),
  deleteOutboxAttachment: (outboxId: string, attachmentId: string) =>
    request<{ ok: boolean; removed: OutboxAttachment; item: OutboxRecord }>(
      `/api/outbox/${outboxId}/attachments/${attachmentId}`,
      { method: 'DELETE' }
    ),
  fetchAttachmentBlob: async (
    outboxId: string,
    attachmentId: string,
    inline = false
  ): Promise<Blob> => {
    const headers: Record<string, string> = {};
    const adminToken = getStoredAdminToken();
    if (adminToken) {
      headers['X-Admin-Token'] = adminToken;
    }
    const qs = inline ? '?inline=1' : '';
    const res = await fetch(
      `/api/outbox/${outboxId}/attachments/${attachmentId}/download${qs}`,
      { headers }
    );
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(
        data.error || `Failed to download attachment (${res.status})`,
        res.status
      );
    }
    return res.blob();
  },
  updateOutbox: (
    id: string,
    payload: Partial<{
      to_addr: string;
      cc_addr: string;
      bcc_addr: string;
      subject: string;
      body_text: string;
      scheduled_for: string | null;
      timezone: string;
    }>
  ) =>
    request<{ item: OutboxRecord }>(`/api/outbox/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  approveOutbox: (
    id: string,
    opts?: {
      send_now?: boolean;
      confirm_send_now?: boolean;
      scheduled_for?: string;
      timezone?: string;
      expected_updated_at?: string;
    }
  ) =>
    request<{ item: OutboxRecord }>(`/api/outbox/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  rejectOutbox: (id: string, reason?: string) =>
    request<{ item: OutboxRecord }>(`/api/outbox/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  deleteOutbox: (id: string) =>
    request<{ ok: boolean }>(`/api/outbox/${id}`, { method: 'DELETE' }),

  tickScheduler: () =>
    request<{
      ok: boolean;
      recovered: number;
      processed: number;
      sent: number;
      retried: number;
      failed: number;
    }>('/api/scheduler/tick', { method: 'POST' }),

  listTokens: () => request<{ tokens: PublicApiToken[] }>('/api/tokens'),
  createToken: (name: string, scopes: TokenScope[]) =>
    request<{ token: PublicApiToken; plaintext_token: string }>('/api/tokens', {
      method: 'POST',
      body: JSON.stringify({ name, scopes }),
    }),
  revokeToken: (id: string) =>
    request<{ ok: boolean }>(`/api/tokens/${id}`, { method: 'DELETE' }),

  listPendingPairings: () =>
    request<{ pairings: PublicPairingRequest[] }>('/api/pairing/pending'),
  approvePairing: (id: string) =>
    request<{ ok: boolean; pairing: PublicPairingRequest; token: PublicApiToken }>(
      `/api/pairing/${encodeURIComponent(id)}/approve`,
      { method: 'POST' }
    ),
  denyPairing: (id: string) =>
    request<{ ok: boolean; pairing: PublicPairingRequest }>(
      `/api/pairing/${encodeURIComponent(id)}/deny`,
      { method: 'POST' }
    ),

  listAudit: () => request<{ logs: AuditLogRecord[] }>('/api/audit?limit=40'),

  getAutostart: () => request<{ autostart: AutostartStatus }>('/api/system/autostart'),
  setAutostart: (enabled: boolean) =>
    request<{ ok: boolean; autostart: AutostartStatus }>('/api/system/autostart', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  seedDemo: () => request<{ ok: boolean }>('/api/demo/seed', { method: 'POST' }),
};
