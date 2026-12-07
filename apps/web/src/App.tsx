import { useEffect, useMemo, useState } from 'react';
import DOMPurify from 'dompurify';
import {
  Inbox,
  Sparkles,
  Clock,
  FileEdit,
  Send,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  CheckCircle2,
  XCircle,
  Mail,
  Trash2,
  Reply,
  FlaskConical,
  Plug,
} from 'lucide-react';
import { api } from './lib/api';
import {
  AuditLogRecord,
  HealthInfo,
  MessageRecord,
  OutboxRecord,
  PublicAccount,
  PublicApiToken,
} from './types';
import { AccountModal } from './components/AccountModal';
import { ComposerModal } from './components/ComposerModal';
import { TokensPanel } from './components/TokensPanel';

type NavView = 'inbox' | 'approvals' | 'scheduled' | 'drafts' | 'sent' | 'tokens';

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function App() {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [accounts, setAccounts] = useState<PublicAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [view, setView] = useState<NavView>('inbox');

  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [outbox, setOutbox] = useState<OutboxRecord[]>([]);
  const [tokens, setTokens] = useState<PublicApiToken[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);

  const [search, setSearch] = useState('');
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [selectedOutboxId, setSelectedOutboxId] = useState<string | null>(null);

  // Editable state for outbox detail
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');

  const [showAccountModal, setShowAccountModal] = useState(false);
  const [composerProps, setComposerProps] = useState<{
    open: boolean;
    to?: string;
    subject?: string;
    body?: string;
  }>({ open: false });

  const [syncing, setSyncing] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const flash = (msg: string) => {
    setBanner(msg);
    setTimeout(() => setBanner(null), 3500);
  };

  const refreshAll = async (accountFilter = selectedAccountId) => {
    try {
      const [h, accRes, msgRes, outRes, tokRes, audRes] = await Promise.all([
        api.health(),
        api.listAccounts(),
        api.listMessages({ account_id: accountFilter || undefined, q: search || undefined }),
        api.listOutbox({ account_id: accountFilter || undefined }),
        api.listTokens(),
        api.listAudit(),
      ]);
      setHealth(h);
      setAccounts(accRes.accounts);
      setMessages(msgRes.messages);
      setOutbox(outRes.items);
      setTokens(tokRes.tokens);
      setAuditLogs(audRes.logs);
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Failed to load data');
    }
  };

  useEffect(() => {
    void refreshAll();
  }, [selectedAccountId]);

  const pendingApprovals = useMemo(
    () => outbox.filter((o) => o.status === 'pending_approval'),
    [outbox]
  );
  const scheduledItems = useMemo(
    () => outbox.filter((o) => o.status === 'scheduled' || o.status === 'sending'),
    [outbox]
  );
  const draftItems = useMemo(() => outbox.filter((o) => o.status === 'draft'), [outbox]);
  const sentItems = useMemo(
    () =>
      outbox.filter(
        (o) => o.status === 'sent' || o.status === 'failed' || o.status === 'rejected'
      ),
    [outbox]
  );

  const visibleOutbox = useMemo(() => {
    const base =
      view === 'approvals'
        ? pendingApprovals
        : view === 'scheduled'
        ? scheduledItems
        : view === 'drafts'
        ? draftItems
        : sentItems;
    if (!search.trim()) return base;
    const q = search.toLowerCase();
    return base.filter(
      (i) =>
        i.subject.toLowerCase().includes(q) ||
        i.to_addr.toLowerCase().includes(q) ||
        i.body_text.toLowerCase().includes(q)
    );
  }, [view, pendingApprovals, scheduledItems, draftItems, sentItems, search]);

  const selectedMessage = useMemo(
    () => messages.find((m) => m.id === selectedMessageId) ?? null,
    [messages, selectedMessageId]
  );

  const selectedOutbox = useMemo(
    () => outbox.find((o) => o.id === selectedOutboxId) ?? null,
    [outbox, selectedOutboxId]
  );

  useEffect(() => {
    if (selectedOutbox) {
      setEditSubject(selectedOutbox.subject);
      setEditBody(selectedOutbox.body_text);
    }
  }, [selectedOutbox?.id]);

  const handleSync = async () => {
    const target = selectedAccountId || accounts[0]?.id;
    if (!target) {
      flash('Connect an email account first.');
      return;
    }
    setSyncing(true);
    try {
      const res = await api.syncAccount(target);
      flash(`Synced ${res.synced} message(s) from IMAP.`);
      await refreshAll();
    } catch (err) {
      flash(err instanceof Error ? err.message : 'IMAP sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleSeedDemo = async () => {
    await api.seedDemo();
    flash('Loaded Sandbox Demo inbox + AI Approval Queue item!');
    setView('approvals');
    await refreshAll();
  };

  const sanitizedHtml = useMemo(() => {
    if (!selectedMessage?.html_body) return '';
    return DOMPurify.sanitize(selectedMessage.html_body);
  }, [selectedMessage?.html_body]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-slate-950 text-slate-100">
      {/* Pane 1: Left Navigation Rail */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-slate-800/90 bg-slate-900/70">
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-600 shadow-lg shadow-indigo-600/30">
              <Mail className="h-4 w-4 text-white" />
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight text-white">OuranaMail</div>
              <div className="text-[11px] text-slate-400">Open-Source AI + MCP Mail</div>
            </div>
          </div>
        </div>

        <div className="p-3">
          <button
            onClick={() => setComposerProps({ open: true })}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-md shadow-indigo-600/20 hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> Compose / Schedule
          </button>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-1">
          {(
            [
              { id: 'inbox', label: 'Inbox', icon: Inbox, count: messages.filter((m) => !m.is_read).length },
              {
                id: 'approvals',
                label: 'AI Approval Queue',
                icon: Sparkles,
                count: pendingApprovals.length,
                highlight: true,
              },
              { id: 'scheduled', label: 'Scheduled', icon: Clock, count: scheduledItems.length },
              { id: 'drafts', label: 'Drafts', icon: FileEdit, count: draftItems.length },
              { id: 'sent', label: 'Sent & History', icon: Send, count: sentItems.length },
              { id: 'tokens', label: 'AI / MCP Plugins', icon: KeyRound, count: tokens.filter((t) => !t.revoked_at).length },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setView(item.id);
                  setSelectedMessageId(null);
                  setSelectedOutboxId(null);
                }}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-sm transition ${
                  active
                    ? 'bg-indigo-600/20 font-medium text-white'
                    : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon
                    className={`h-4 w-4 ${
                      'highlight' in item && item.highlight
                        ? 'text-amber-400'
                        : active
                        ? 'text-indigo-400'
                        : 'text-slate-400'
                    }`}
                  />
                  {item.label}
                </span>
                {item.count > 0 && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      'highlight' in item && item.highlight
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Connected Accounts Section */}
        <div className="border-t border-slate-800 p-3 space-y-2">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Mailboxes ({accounts.length})
            </span>
            <button
              onClick={() => setShowAccountModal(true)}
              className="text-xs font-medium text-indigo-400 hover:text-indigo-300"
            >
              + Add
            </button>
          </div>

          <select
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
            className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 outline-none"
          >
            <option value="">All Accounts</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.email}
              </option>
            ))}
          </select>

          <div className="flex gap-2">
            <button
              onClick={handleSync}
              disabled={syncing}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 py-1.5 text-xs text-slate-300 hover:border-slate-700 hover:text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? 'Syncing' : 'Sync IMAP'}
            </button>
            {accounts.length === 0 && (
              <button
                onClick={handleSeedDemo}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 py-1.5 text-xs text-indigo-300 hover:bg-indigo-500/20"
              >
                <FlaskConical className="h-3.5 w-3.5" /> Demo
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {banner && (
          <div className="border-b border-indigo-500/30 bg-indigo-600/20 px-4 py-2 text-center text-xs font-medium text-indigo-200">
            {banner}
          </div>
        )}

        {view === 'tokens' ? (
          <TokensPanel
            tokens={tokens}
            auditLogs={auditLogs}
            publicUrl={health?.public_url || 'http://localhost:4545'}
            onRefresh={() => refreshAll()}
          />
        ) : (
          <div className="flex flex-1 overflow-hidden">
            {/* Pane 2: List Column */}
            <section className="flex w-96 shrink-0 flex-col border-r border-slate-800/90 bg-slate-950/60">
              <div className="border-b border-slate-800 p-3">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && view === 'inbox') void refreshAll();
                    }}
                    placeholder={`Search ${view}...`}
                    className="w-full rounded-xl border border-slate-800 bg-slate-900 py-2 pl-9 pr-3 text-xs text-white outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="flex-1 divide-y divide-slate-800/70 overflow-y-auto">
                {view === 'inbox' ? (
                  messages.length === 0 ? (
                    <div className="p-8 text-center">
                      <Plug className="mx-auto h-8 w-8 text-slate-600" />
                      <p className="mt-3 text-sm font-medium text-slate-300">No messages yet</p>
                      <p className="mt-1 text-xs text-slate-500">
                        Connect an IMAP/SMTP account (like you@yourdomain.com) or load the Sandbox
                        Demo.
                      </p>
                      <div className="mt-4 flex justify-center gap-2">
                        <button
                          onClick={() => setShowAccountModal(true)}
                          className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                        >
                          Connect Mailbox
                        </button>
                        <button
                          onClick={handleSeedDemo}
                          className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                        >
                          Load Demo
                        </button>
                      </div>
                    </div>
                  ) : (
                    messages.map((m) => (
                      <button
                        key={m.id}
                        onClick={async () => {
                          setSelectedMessageId(m.id);
                          if (!m.is_read) {
                            await api.markRead(m.id, true);
                            void refreshAll();
                          }
                        }}
                        className={`block w-full px-4 py-3 text-left transition ${
                          selectedMessageId === m.id
                            ? 'bg-indigo-600/15'
                            : 'hover:bg-slate-900/70'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`truncate text-xs ${
                              m.is_read ? 'text-slate-300' : 'font-semibold text-white'
                            }`}
                          >
                            {m.from_addr}
                          </span>
                          <span className="shrink-0 text-[11px] text-slate-500">
                            {formatTime(m.received_at)}
                          </span>
                        </div>
                        <div
                          className={`mt-1 truncate text-xs ${
                            m.is_read ? 'text-slate-400' : 'font-semibold text-indigo-200'
                          }`}
                        >
                          {m.subject}
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11px] text-slate-500">{m.snippet}</p>
                      </button>
                    ))
                  )
                ) : visibleOutbox.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    Nothing in this queue yet.
                  </div>
                ) : (
                  visibleOutbox.map((item) => (
                    <button
                      key={item.id}
                      onClick={() => setSelectedOutboxId(item.id)}
                      className={`block w-full px-4 py-3 text-left transition ${
                        selectedOutboxId === item.id
                          ? 'bg-indigo-600/15'
                          : 'hover:bg-slate-900/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium text-white">
                          To: {item.to_addr}
                        </span>
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                            item.status === 'pending_approval'
                              ? 'bg-amber-500/20 text-amber-300'
                              : item.status === 'scheduled'
                              ? 'bg-indigo-500/20 text-indigo-300'
                              : item.status === 'sent'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : item.status === 'failed' || item.status === 'rejected'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-slate-800 text-slate-300'
                          }`}
                        >
                          {item.status.replace('_', ' ')}
                        </span>
                      </div>
                      <div className="mt-1 truncate text-xs text-slate-300">{item.subject}</div>
                      <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
                        <span>by {item.created_by}</span>
                        <span>
                          {item.scheduled_for
                            ? `Sched: ${formatTime(item.scheduled_for)}`
                            : formatTime(item.created_at)}
                        </span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </section>

            {/* Pane 3: Reader / Approval Action Pane */}
            <main className="flex flex-1 flex-col overflow-y-auto bg-slate-950 p-6">
              {view === 'inbox' && selectedMessage ? (
                <div className="mx-auto w-full max-w-3xl space-y-5">
                  <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
                    <div>
                      <h1 className="text-lg font-semibold text-white">{selectedMessage.subject}</h1>
                      <div className="mt-1.5 space-y-0.5 text-xs text-slate-400">
                        <div>
                          <span className="text-slate-500">From:</span> {selectedMessage.from_addr}
                        </div>
                        <div>
                          <span className="text-slate-500">To:</span> {selectedMessage.to_addr}
                        </div>
                        <div>
                          <span className="text-slate-500">Received:</span>{' '}
                          {formatTime(selectedMessage.received_at)}
                        </div>
                      </div>
                    </div>
                    <button
                      onClick={() =>
                        setComposerProps({
                          open: true,
                          to: selectedMessage.from_addr,
                          subject: selectedMessage.subject.startsWith('Re:')
                            ? selectedMessage.subject
                            : `Re: ${selectedMessage.subject}`,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                    >
                      <Reply className="h-3.5 w-3.5" /> Reply
                    </button>
                  </div>

                  {sanitizedHtml ? (
                    <iframe
                      title="Email content"
                      sandbox="allow-popups allow-popups-to-escape-sandbox"
                      srcDoc={`<style>body{font-family:system-ui,sans-serif;color:#e2e8f0;background:#0f172a;padding:16px;line-height:1.6;}a{color:#818cf8;}</style>${sanitizedHtml}`}
                      className="h-[65vh] w-full rounded-xl border border-slate-800 bg-slate-900"
                    />
                  ) : (
                    <pre className="whitespace-pre-wrap rounded-xl border border-slate-800 bg-slate-900/70 p-5 font-sans text-sm leading-relaxed text-slate-200">
                      {selectedMessage.text_body}
                    </pre>
                  )}
                </div>
              ) : view !== 'inbox' && selectedOutbox ? (
                <div className="mx-auto w-full max-w-3xl space-y-5">
                  <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="rounded-md bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-indigo-300">
                          {selectedOutbox.created_by}
                        </span>
                        <span className="text-xs text-slate-400">
                          Target time: {formatTime(selectedOutbox.scheduled_for)} (
                          {selectedOutbox.timezone})
                        </span>
                      </div>
                      <div className="mt-2 text-xs text-slate-400">
                        To: <span className="text-white">{selectedOutbox.to_addr}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {(selectedOutbox.status === 'pending_approval' ||
                        selectedOutbox.status === 'draft') && (
                        <>
                          <button
                            onClick={async () => {
                              await api.updateOutbox(selectedOutbox.id, {
                                subject: editSubject,
                                body_text: editBody,
                              });
                              await api.approveOutbox(selectedOutbox.id, { send_now: false });
                              flash('Approved & queued for scheduled delivery!');
                              await refreshAll();
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> Approve & Schedule
                          </button>
                          <button
                            onClick={async () => {
                              await api.updateOutbox(selectedOutbox.id, {
                                subject: editSubject,
                                body_text: editBody,
                              });
                              await api.approveOutbox(selectedOutbox.id, { send_now: true });
                              flash('Approved & dispatched immediately!');
                              await refreshAll();
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
                          >
                            <Send className="h-3.5 w-3.5" /> Send Now
                          </button>
                          <button
                            onClick={async () => {
                              await api.rejectOutbox(selectedOutbox.id);
                              flash('Rejected AI proposal.');
                              await refreshAll();
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/10"
                          >
                            <XCircle className="h-3.5 w-3.5" /> Reject
                          </button>
                        </>
                      )}
                      <button
                        onClick={async () => {
                          await api.deleteOutbox(selectedOutbox.id);
                          setSelectedOutboxId(null);
                          await refreshAll();
                        }}
                        className="rounded-lg border border-slate-700 p-2 text-slate-400 hover:bg-slate-800 hover:text-white"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {selectedOutbox.error_message && (
                    <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
                      Error / Note: {selectedOutbox.error_message}
                    </div>
                  )}

                  {selectedOutbox.smtp_message_id && (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-300">
                      Delivered at {formatTime(selectedOutbox.sent_at)} • SMTP Message-ID:{' '}
                      <code>{selectedOutbox.smtp_message_id}</code>
                    </div>
                  )}

                  <div className="space-y-3">
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">Subject</label>
                      <input
                        value={editSubject}
                        disabled={selectedOutbox.status === 'sent'}
                        onChange={(e) => setEditSubject(e.target.value)}
                        className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-white outline-none focus:border-indigo-500 disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">Body</label>
                      <textarea
                        rows={12}
                        value={editBody}
                        disabled={selectedOutbox.status === 'sent'}
                        onChange={(e) => setEditBody(e.target.value)}
                        className="w-full rounded-xl border border-slate-800 bg-slate-900 p-4 text-sm leading-relaxed text-slate-100 outline-none focus:border-indigo-500 disabled:opacity-60"
                      />
                    </div>
                    {selectedOutbox.status !== 'sent' && (
                      <button
                        onClick={async () => {
                          await api.updateOutbox(selectedOutbox.id, {
                            subject: editSubject,
                            body_text: editBody,
                          });
                          flash('Saved edits.');
                          await refreshAll();
                        }}
                        className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                      >
                        Save Edits
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex h-full flex-col items-center justify-center text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-900 border border-slate-800">
                    <Sparkles className="h-5 w-5 text-indigo-400" />
                  </div>
                  <h2 className="mt-4 text-sm font-semibold text-white">
                    Select an email or AI proposal to inspect
                  </h2>
                  <p className="mt-1 max-w-sm text-xs text-slate-500">
                    Any AI tool connected via <code className="text-indigo-300">/mcp</code> can
                    draft and schedule messages directly into your AI Approval Queue for 1-click
                    review.
                  </p>
                </div>
              )}
            </main>
          </div>
        )}
      </div>

      {showAccountModal && (
        <AccountModal
          onClose={() => setShowAccountModal(false)}
          onCreated={() => {
            flash('Email account added & encrypted!');
            void refreshAll();
          }}
        />
      )}

      {composerProps.open && (
        <ComposerModal
          accounts={accounts}
          defaultAccountId={selectedAccountId || accounts[0]?.id}
          initialTo={composerProps.to}
          initialSubject={composerProps.subject}
          initialBody={composerProps.body}
          onClose={() => setComposerProps({ open: false })}
          onDone={() => {
            flash('Email saved / scheduled!');
            void refreshAll();
          }}
        />
      )}
    </div>
  );
}
