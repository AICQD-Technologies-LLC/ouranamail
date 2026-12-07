import {
  AuditLogRecord,
  HealthInfo,
  MessageRecord,
  OutboxRecord,
  PublicAccount,
  PublicApiToken,
  TokenScope,
} from '../types';

function getHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const adminToken = localStorage.getItem('ouranamail_admin_token');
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
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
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
  }) =>
    request<{ item: OutboxRecord }>('/api/outbox', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateOutbox: (
    id: string,
    payload: Partial<{
      to_addr: string;
      cc_addr: string;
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
  approveOutbox: (id: string, opts?: { send_now?: boolean; scheduled_for?: string }) =>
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
    request<{ ok: boolean; processed: number; sent: number; failed: number }>(
      '/api/scheduler/tick',
      { method: 'POST' }
    ),

  listTokens: () => request<{ tokens: PublicApiToken[] }>('/api/tokens'),
  createToken: (name: string, scopes: TokenScope[]) =>
    request<{ token: PublicApiToken; plaintext_token: string }>('/api/tokens', {
      method: 'POST',
      body: JSON.stringify({ name, scopes }),
    }),
  revokeToken: (id: string) =>
    request<{ ok: boolean }>(`/api/tokens/${id}`, { method: 'DELETE' }),

  listAudit: () => request<{ logs: AuditLogRecord[] }>('/api/audit?limit=40'),

  seedDemo: () => request<{ ok: boolean }>('/api/demo/seed', { method: 'POST' }),
};
