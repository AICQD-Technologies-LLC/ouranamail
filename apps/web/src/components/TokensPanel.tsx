import { useEffect, useState } from 'react';
import { KeyRound, Copy, Check, Trash2, ShieldAlert, Terminal, Power } from 'lucide-react';
import { api } from '../lib/api';
import { AuditLogRecord, AutostartStatus, PublicApiToken, TokenScope } from '../types';

interface Props {
  tokens: PublicApiToken[];
  auditLogs: AuditLogRecord[];
  publicUrl: string;
  onRefresh: () => void;
}

const ALL_SCOPES: { id: TokenScope; label: string; desc: string }[] = [
  { id: 'mail.read', label: 'mail.read', desc: 'List, search, and read emails' },
  { id: 'mail.draft', label: 'mail.draft', desc: 'Create and edit drafts' },
  {
    id: 'mail.schedule',
    label: 'mail.schedule',
    desc: 'Propose scheduled emails into AI Approval Queue',
  },
  {
    id: 'mail.send',
    label: 'mail.send',
    desc: 'Approve & send without human click (use with caution)',
  },
];

export function TokensPanel({ tokens, auditLogs, publicUrl, onRefresh }: Props) {
  const [name, setName] = useState('Antigravity Agent');
  const [selectedScopes, setSelectedScopes] = useState<TokenScope[]>([
    'mail.read',
    'mail.draft',
    'mail.schedule',
  ]);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getAutostart()
      .then((res) => {
        if (active) {
          setAutostart(res.autostart.available ? res.autostart : null);
        }
      })
      .catch(() => {
        // Hide auto-start toggle when endpoint fails or is unavailable (e.g. Docker)
        if (active) setAutostart(null);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleToggleAutostart = async () => {
    if (!autostart || autostartBusy) return;
    setAutostartBusy(true);
    setAutostartError(null);
    try {
      const res = await api.setAutostart(!autostart.installed);
      setAutostart(res.autostart);
      onRefresh();
    } catch (err) {
      setAutostartError(err instanceof Error ? err.message : 'Failed to update auto-start');
    } finally {
      setAutostartBusy(false);
    }
  };

  const toggleScope = (scope: TokenScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedScopes.length) return;
    setCreating(true);
    try {
      const res = await api.createToken(name, selectedScopes);
      setNewToken(res.plaintext_token);
      setName('');
      onRefresh();
    } finally {
      setCreating(false);
    }
  };

  const copyText = (id: string, value: string) => {
    navigator.clipboard.writeText(value);
    setCopiedKey(id);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        ouranamail: {
          url: `${publicUrl.replace(/\/$/, '')}/mcp`,
          headers: {
            Authorization: `Bearer ${newToken || 'om_live_YOUR_TOKEN_HERE'}`,
          },
        },
      },
    },
    null,
    2
  );

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl space-y-6">
        <div>
          <h1 className="text-xl font-semibold text-white">Settings &amp; AI Plug-In Hub (Universal MCP Gateway)</h1>
          <p className="mt-1 text-sm text-slate-400">
            Manage background auto-start and generate scoped Bearer tokens to plug OuranaMail into
            Antigravity, Claude, Cursor, or any MCP-compatible agent. Leave{' '}
            <code className="text-amber-300">mail.send</code> unchecked to keep all AI emails inside
            your Human-in-the-Loop Approval Queue.
          </p>
        </div>

        {/* Background & Auto-Start Settings (hidden when unavailable, e.g. Docker) */}
        {autostart && autostart.available && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Power className="h-4 w-4 text-emerald-400" />
                  Start Automatically at Login
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      autostart.installed
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {autostart.installed ? 'Enabled' : 'Disabled'}
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  Keeps OuranaMail running silently in the background with crash recovery so closing
                  your browser or terminal won&apos;t interrupt email sync or scheduled sends.
                  {autostart.method ? ` (${autostart.method})` : ''}
                </p>
              </div>
              <button
                type="button"
                disabled={autostartBusy}
                onClick={handleToggleAutostart}
                className={`shrink-0 rounded-lg px-4 py-2 text-xs font-semibold transition disabled:opacity-50 ${
                  autostart.installed
                    ? 'border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                    : 'bg-emerald-600 text-white hover:bg-emerald-500'
                }`}
              >
                {autostartBusy
                  ? 'Updating...'
                  : autostart.installed
                  ? 'Disable Auto-Start'
                  : 'Enable Auto-Start'}
              </button>
            </div>
            {autostartError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {autostartError}
              </div>
            )}
            <p className="text-[11px] text-slate-500">
              Note: OuranaMail can&apos;t send while your computer is asleep or off; due emails go out
              when it wakes. For 24/7 sending, run it on an always-on machine with Docker.
            </p>
          </div>
        )}

        {/* Create Token Form */}
        <form
          onSubmit={handleCreate}
          className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 space-y-4"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            Create Scoped AI Token
          </div>

          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            placeholder="Agent Name (e.g. Antigravity, Claude Desktop, Follow-up Bot)"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
          />

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {ALL_SCOPES.map((s) => (
              <label
                key={s.id}
                className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-xs transition ${
                  selectedScopes.includes(s.id)
                    ? 'border-indigo-500/70 bg-indigo-500/10'
                    : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                }`}
              >
                <input
                  type="checkbox"
                  checked={selectedScopes.includes(s.id)}
                  onChange={() => toggleScope(s.id)}
                  className="mt-0.5"
                />
                <div>
                  <div className="font-mono font-semibold text-white">{s.label}</div>
                  <div className="text-slate-400">{s.desc}</div>
                </div>
              </label>
            ))}
          </div>

          <button
            type="submit"
            disabled={creating || selectedScopes.length === 0}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {creating ? 'Generating...' : 'Generate Token'}
          </button>

          {newToken && (
            <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-emerald-300">
                  Copy your new token now — it will never be shown again:
                </span>
                <button
                  type="button"
                  onClick={() => copyText('new-token', newToken)}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600/30 px-2.5 py-1 text-xs text-emerald-200 hover:bg-emerald-600/50"
                >
                  {copiedKey === 'new-token' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedKey === 'new-token' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <code className="mt-2 block break-all rounded-lg bg-slate-950 p-2.5 font-mono text-xs text-emerald-300">
                {newToken}
              </code>
            </div>
          )}
        </form>

        {/* Copy-Paste MCP Config */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Terminal className="h-4 w-4 text-indigo-400" />
              Universal MCP Client Config (Streamable HTTP)
            </div>
            <button
              onClick={() => copyText('mcp-snippet', mcpSnippet)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
            >
              {copiedKey === 'mcp-snippet' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedKey === 'mcp-snippet' ? 'Copied JSON' : 'Copy JSON'}
            </button>
          </div>
          <pre className="mt-3 overflow-x-auto rounded-xl bg-slate-950 p-4 font-mono text-xs text-indigo-200">
            {mcpSnippet}
          </pre>
        </div>

        {/* Active Tokens */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
          <h3 className="mb-3 text-sm font-semibold text-white">Issued Tokens ({tokens.length})</h3>
          {tokens.length === 0 ? (
            <p className="text-xs text-slate-400">No tokens issued yet.</p>
          ) : (
            <div className="divide-y divide-slate-800">
              {tokens.map((t) => (
                <div key={t.id} className="flex items-center justify-between py-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-white">{t.name}</span>
                      <code className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                        {t.token_prefix}...
                      </code>
                      {t.revoked_at && (
                        <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">
                          REVOKED
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {t.scopes.map((sc) => (
                        <span
                          key={sc}
                          className="rounded-md bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-indigo-300"
                        >
                          {sc}
                        </span>
                      ))}
                    </div>
                  </div>
                  {!t.revoked_at && (
                    <button
                      onClick={async () => {
                        await api.revokeToken(t.id);
                        onRefresh();
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 px-2.5 py-1.5 text-xs text-rose-300 hover:bg-rose-500/10"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Audit Log */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
            <ShieldAlert className="h-4 w-4 text-amber-400" />
            AI & Outbox Audit Log
          </div>
          {auditLogs.length === 0 ? (
            <p className="text-xs text-slate-400">No actions recorded yet.</p>
          ) : (
            <div className="max-h-64 space-y-1.5 overflow-y-auto font-mono text-xs">
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="flex items-start justify-between gap-4 rounded-lg bg-slate-950/70 px-3 py-2"
                >
                  <div>
                    <span className="text-indigo-300">{log.actor}</span>{' '}
                    <span className="text-emerald-300">{log.action}</span>{' '}
                    <span className="text-slate-400">{log.details}</span>
                  </div>
                  <span className="shrink-0 text-[11px] text-slate-500">
                    {new Date(log.created_at).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
