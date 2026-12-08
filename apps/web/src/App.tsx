import { useEffect, useMemo, useRef, useState } from 'react';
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
  Lock,
  LogOut,
  ImageOff,
  Eye,
  AlertTriangle,
  Paperclip,
  FileText,
  Download,
  ExternalLink,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  clearStoredAdminToken,
  fileToBase64Attachment,
  formatFileSize,
  getStoredAdminToken,
  setStoredAdminToken,
} from './lib/api';
import {
  COMMON_TIMEZONES,
  formatInTimeZone,
  formatLocalTimePreview,
  nextMorningInZone,
  zonedWallTimeToUtcIsoWithInfo,
} from './lib/timezone';
import {
  AuditLogRecord,
  HealthInfo,
  MessageRecord,
  OutboxAttachment,
  OutboxRecord,
  PublicAccount,
  PublicApiToken,
  PublicPairingRequest,
} from './types';
import { AccountModal } from './components/AccountModal';
import { ComposerModal } from './components/ComposerModal';
import { TokensPanel } from './components/TokensPanel';

type NavView = 'inbox' | 'approvals' | 'scheduled' | 'drafts' | 'sent' | 'tokens';

const VALID_NAV_VIEWS = new Set<NavView>([
  'inbox',
  'approvals',
  'scheduled',
  'drafts',
  'sent',
  'tokens',
]);

function navViewForOutboxStatus(status: OutboxRecord['status']): NavView {
  if (status === 'draft') return 'drafts';
  if (status === 'pending_approval') return 'approvals';
  if (status === 'scheduled' || status === 'sending') return 'scheduled';
  return 'sent';
}

function parseInitialDeepLink(): { view: NavView; outboxId: string | null } {
  try {
    const params = new URLSearchParams(window.location.search);
    const rawView = (params.get('view') || '').trim().toLowerCase() as NavView;
    const rawOutbox = (params.get('outbox') || '').trim() || null;
    const view: NavView = VALID_NAV_VIEWS.has(rawView)
      ? rawView
      : rawOutbox
      ? 'drafts'
      : 'inbox';
    return { view, outboxId: rawOutbox };
  } catch {
    return { view: 'inbox', outboxId: null };
  }
}

function syncBrowserDeepLink(view: NavView, outboxId: string | null): void {
  try {
    const params = new URLSearchParams();
    if (view !== 'inbox' || outboxId) {
      params.set('view', view);
    }
    if (outboxId && view !== 'inbox' && view !== 'tokens') {
      params.set('outbox', outboxId);
    }
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}`;
    if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(null, '', nextUrl);
    }
  } catch {
    // Ignore history API errors
  }
}

const REMOTE_CSS_URL_REGEX = /url\(\s*['"]?\s*(?:https?:)?\/\/[^)]*\)/gi;
const REMOTE_URL_REGEX = /^(https?:)?\/\//i;
const FORBIDDEN_HEAD_TAGS = new Set(['LINK', 'META', 'BASE']);

// Register DOMPurify remote-resource blocking hooks once at module level
const sanitizeState = {
  blockRemote: false,
  blockedCount: 0,
};
let domPurifyHooksRegistered = false;

function ensureDomPurifyHooks(): void {
  if (domPurifyHooksRegistered) return;
  domPurifyHooksRegistered = true;

  DOMPurify.addHook('uponSanitizeElement', (node) => {
    if (!sanitizeState.blockRemote) return;
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();

    if (FORBIDDEN_HEAD_TAGS.has(tag)) {
      sanitizeState.blockedCount += 1;
      return;
    }

    if (tag === 'STYLE' && el.textContent) {
      const matches = el.textContent.match(REMOTE_CSS_URL_REGEX);
      if (matches && matches.length > 0) {
        sanitizeState.blockedCount += matches.length;
        el.textContent = el.textContent.replace(REMOTE_CSS_URL_REGEX, 'none');
      }
    }
  });

  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (!sanitizeState.blockRemote) return;
    const tag = node.tagName.toUpperCase();
    const attr = data.attrName.toLowerCase();
    const val = (data.attrValue || '').trim();

    if (
      (tag === 'IMG' && (attr === 'src' || attr === 'srcset') && REMOTE_URL_REGEX.test(val)) ||
      (tag === 'SOURCE' && attr === 'srcset' && REMOTE_URL_REGEX.test(val)) ||
      (tag === 'VIDEO' && attr === 'poster' && REMOTE_URL_REGEX.test(val)) ||
      (attr === 'background' && REMOTE_URL_REGEX.test(val))
    ) {
      sanitizeState.blockedCount += 1;
      data.keepAttr = false;
      return;
    }

    if (attr === 'style' && val) {
      const matches = val.match(REMOTE_CSS_URL_REGEX);
      if (matches && matches.length > 0) {
        sanitizeState.blockedCount += matches.length;
        data.attrValue = val.replace(REMOTE_CSS_URL_REGEX, 'none');
      }
    }
  });
}

function sanitizeEmailHtml(
  rawHtml: string,
  allowRemoteImages: boolean
): { html: string; blockedCount: number } {
  if (!rawHtml) return { html: '', blockedCount: 0 };
  ensureDomPurifyHooks();

  sanitizeState.blockRemote = !allowRemoteImages;
  sanitizeState.blockedCount = 0;

  try {
    const html = DOMPurify.sanitize(rawHtml, {
      FORBID_TAGS: ['link', 'meta', 'base'],
    });
    return { html, blockedCount: sanitizeState.blockedCount };
  } finally {
    sanitizeState.blockRemote = false;
  }
}

function consumeHashAdminToken(): boolean {
  try {
    const rawHash = window.location.hash;
    if (!rawHash || rawHash.length < 2) return false;
    const params = new URLSearchParams(rawHash.slice(1));
    const tok = params.get('token')?.trim();
    if (!tok) return false;
    setStoredAdminToken(tok);
    window.history.replaceState(
      null,
      '',
      window.location.pathname + window.location.search
    );
    return true;
  } catch {
    return false;
  }
}

export function App() {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [loginInput, setLoginInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  const initialDeepLink = useMemo(() => parseInitialDeepLink(), []);
  const pendingDeepLinkOutboxIdRef = useRef<string | null>(initialDeepLink.outboxId);

  const [accounts, setAccounts] = useState<PublicAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [view, setView] = useState<NavView>(initialDeepLink.view);

  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [outbox, setOutbox] = useState<OutboxRecord[]>([]);
  const [outboxLoaded, setOutboxLoaded] = useState(false);
  const [tokens, setTokens] = useState<PublicApiToken[]>([]);
  const [pendingPairings, setPendingPairings] = useState<PublicPairingRequest[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);

  const [search, setSearch] = useState('');
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [selectedOutboxId, setSelectedOutboxId] = useState<string | null>(
    initialDeepLink.outboxId
  );
  const [loadRemoteImages, setLoadRemoteImages] = useState(false);

  // Editable state for ALL outbox fields (To, CC, BCC, Subject, Body)
  const [editTo, setEditTo] = useState('');
  const [editCc, setEditCc] = useState('');
  const [editBcc, setEditBcc] = useState('');
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');

  // Schedule picker for unscheduled drafts OR past-due confirmation
  const [showApproveScheduler, setShowApproveScheduler] = useState(false);
  const [pastDuePrompt, setPastDuePrompt] = useState(false);
  const [approveTimezone, setApproveTimezone] = useState('America/Chicago');
  const [approveLocalTime, setApproveLocalTime] = useState(() =>
    nextMorningInZone('America/Chicago', 8, 30)
  );

  const [showAccountModal, setShowAccountModal] = useState(false);
  const [composerProps, setComposerProps] = useState<{
    open: boolean;
    to?: string;
    subject?: string;
    body?: string;
  }>({ open: false });

  const [syncing, setSyncing] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const outboxFileInputRef = useRef<HTMLInputElement | null>(null);

  const flash = (msg: string) => {
    setBanner(msg);
    setTimeout(() => setBanner(null), 4000);
  };

  const handleAuthError = (err: unknown): boolean => {
    if (err instanceof ApiError && err.status === 401) {
      clearStoredAdminToken();
      setNeedsLogin(true);
      return true;
    }
    return false;
  };

  const refreshAll = async (accountFilter = selectedAccountId) => {
    try {
      const h = await api.health();
      setHealth(h);

      if (h.admin_auth_required && !getStoredAdminToken()) {
        setNeedsLogin(true);
        return;
      }

      const [accRes, msgRes, outRes, tokRes, audRes, pairRes] = await Promise.all([
        api.listAccounts(),
        api.listMessages({ account_id: accountFilter || undefined, q: search || undefined }),
        api.listOutbox({ account_id: accountFilter || undefined }),
        api.listTokens(),
        api.listAudit(),
        api.listPendingPairings().catch(() => ({ pairings: [] })),
      ]);
      setNeedsLogin(false);
      setAccounts(accRes.accounts);
      setMessages(msgRes.messages);
      setOutbox(outRes.items);
      setOutboxLoaded(true);
      setTokens(tokRes.tokens);
      setPendingPairings(pairRes.pairings);
      setAuditLogs(audRes.logs);
    } catch (err) {
      if (handleAuthError(err)) return;
      flash(err instanceof Error ? err.message : 'Failed to load data');
    }
  };

  useEffect(() => {
    consumeHashAdminToken();
    void refreshAll();
  }, [selectedAccountId]);

  // Resolve 1-click ?outbox=<id> deep links once outbox data loads (even across login)
  useEffect(() => {
    if (!outboxLoaded || needsLogin) return;
    const targetId = pendingDeepLinkOutboxIdRef.current;
    if (!targetId) return;
    pendingDeepLinkOutboxIdRef.current = null;

    const match = outbox.find((item) => item.id === targetId);
    if (match) {
      const targetView = navViewForOutboxStatus(match.status);
      setView(targetView);
      setSelectedOutboxId(match.id);
      syncBrowserDeepLink(targetView, match.id);
    } else {
      flash(`Outbox item '${targetId}' was not found (it may have been deleted).`);
      setSelectedOutboxId(null);
      syncBrowserDeepLink(view, null);
    }
  }, [outboxLoaded, needsLogin, outbox]);

  // Keep browser URL cleanly synced when switching tabs/items after initial load
  useEffect(() => {
    if (needsLogin || pendingDeepLinkOutboxIdRef.current) return;
    syncBrowserDeepLink(view, selectedOutboxId);
  }, [view, selectedOutboxId, needsLogin]);

  // Auto-refresh outbox every 20s while any item is scheduled or sending
  const hasActiveScheduled = useMemo(
    () => outbox.some((o) => o.status === 'scheduled' || o.status === 'sending'),
    [outbox]
  );

  useEffect(() => {
    if (!hasActiveScheduled || needsLogin) return;
    const timer = window.setInterval(() => {
      void refreshAll();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [hasActiveScheduled, needsLogin, selectedAccountId]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoggingIn(true);
    setStoredAdminToken(loginInput);
    try {
      await api.listAccounts();
      setLoginInput('');
      setNeedsLogin(false);
      await refreshAll();
    } catch (err) {
      clearStoredAdminToken();
      setLoginError(
        err instanceof ApiError && err.status === 401
          ? 'Invalid admin token. Please check OURANAMAIL_ADMIN_TOKEN.'
          : err instanceof Error
          ? err.message
          : 'Sign in failed'
      );
    } finally {
      setLoggingIn(false);
    }
  };

  const handleSignOut = () => {
    clearStoredAdminToken();
    setAccounts([]);
    setMessages([]);
    setOutbox([]);
    setTokens([]);
    setPendingPairings([]);
    setAuditLogs([]);
    setNeedsLogin(true);
  };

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
        i.cc_addr.toLowerCase().includes(q) ||
        i.bcc_addr.toLowerCase().includes(q) ||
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
    setLoadRemoteImages(false);
  }, [selectedMessageId]);

  useEffect(() => {
    if (selectedOutbox) {
      setEditTo(selectedOutbox.to_addr);
      setEditCc(selectedOutbox.cc_addr || '');
      setEditBcc(selectedOutbox.bcc_addr || '');
      setEditSubject(selectedOutbox.subject);
      setEditBody(selectedOutbox.body_text);
      setShowApproveScheduler(false);
      setPastDuePrompt(false);
      const tz = selectedOutbox.timezone || 'America/Chicago';
      setApproveTimezone(tz);
      setApproveLocalTime(nextMorningInZone(tz, 8, 30));
    }
  }, [
    selectedOutbox?.id,
    selectedOutbox?.to_addr,
    selectedOutbox?.cc_addr,
    selectedOutbox?.bcc_addr,
    selectedOutbox?.subject,
    selectedOutbox?.body_text,
  ]);

  const approvePreview = useMemo(() => {
    try {
      const { utcIso, dstGapWarning } = zonedWallTimeToUtcIsoWithInfo(
        approveLocalTime,
        approveTimezone
      );
      return { utcIso, dstGapWarning, localPreview: formatLocalTimePreview(utcIso) };
    } catch {
      return null;
    }
  }, [approveLocalTime, approveTimezone]);

  // Save ALL visible fields (To, CC, BCC, Subject, Body) before approving with optimistic concurrency
  const saveAndApprove = async (
    item: OutboxRecord,
    opts: {
      send_now?: boolean;
      confirm_send_now?: boolean;
      scheduled_for?: string;
      timezone?: string;
    }
  ) => {
    try {
      const savedRes = await api.updateOutbox(item.id, {
        to_addr: editTo,
        cc_addr: editCc,
        bcc_addr: editBcc,
        subject: editSubject,
        body_text: editBody,
        ...(opts.timezone ? { timezone: opts.timezone } : {}),
      });
      await api.approveOutbox(item.id, {
        ...opts,
        expected_updated_at: savedRes.item.updated_at,
      });
      setShowApproveScheduler(false);
      setPastDuePrompt(false);
      flash(
        opts.send_now || opts.confirm_send_now
          ? 'Approved & dispatched immediately!'
          : 'Approved & queued for scheduled delivery!'
      );
      await refreshAll();
    } catch (err) {
      if (handleAuthError(err)) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'SCHEDULE_IN_PAST') {
        setPastDuePrompt(true);
        return;
      }
      if (err instanceof ApiError && err.status === 409 && err.code === 'ITEM_CHANGED') {
        flash('Item changed since you opened it — refreshed latest version.');
        await refreshAll();
        return;
      }
      flash(err instanceof Error ? err.message : 'Approval failed');
    }
  };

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
      if (!handleAuthError(err)) {
        flash(err instanceof Error ? err.message : 'IMAP sync failed');
      }
    } finally {
      setSyncing(false);
    }
  };

  const handleSeedDemo = async () => {
    try {
      await api.seedDemo();
      flash('Loaded Sandbox Demo inbox + AI Approval Queue item!');
      setView('approvals');
      await refreshAll();
    } catch (err) {
      if (!handleAuthError(err)) {
        flash(err instanceof Error ? err.message : 'Failed to load demo');
      }
    }
  };

  const PREVIEWABLE_MIMES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'text/plain',
  ]);

  const handleUploadOutboxAttachments = async (outboxId: string, files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachmentBusy(true);
    try {
      const encoded = await Promise.all(
        Array.from(files).map((file) => fileToBase64Attachment(file))
      );
      await api.addOutboxAttachments(outboxId, encoded);
      flash(`Attached ${encoded.length} file(s).`);
      await refreshAll();
    } catch (err) {
      if (!handleAuthError(err)) {
        flash(err instanceof Error ? err.message : 'Failed to upload attachment');
      }
    } finally {
      setAttachmentBusy(false);
      if (outboxFileInputRef.current) outboxFileInputRef.current.value = '';
    }
  };

  const handleRemoveOutboxAttachment = async (outboxId: string, att: OutboxAttachment) => {
    setAttachmentBusy(true);
    try {
      await api.deleteOutboxAttachment(outboxId, att.id);
      flash(`Removed attachment: ${att.filename}`);
      await refreshAll();
    } catch (err) {
      if (!handleAuthError(err)) {
        flash(err instanceof Error ? err.message : 'Failed to remove attachment');
      }
    } finally {
      setAttachmentBusy(false);
    }
  };

  const handleOpenOrDownloadAttachment = async (
    outboxId: string,
    att: OutboxAttachment,
    preview: boolean
  ) => {
    try {
      const blob = await api.fetchAttachmentBlob(outboxId, att.id, preview);
      const blobUrl = URL.createObjectURL(blob);
      if (preview) {
        window.open(blobUrl, '_blank', 'noopener,noreferrer');
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      } else {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = att.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
      }
    } catch (err) {
      if (!handleAuthError(err)) {
        flash(err instanceof Error ? err.message : 'Failed to fetch attachment');
      }
    }
  };

  const sanitizedEmail = useMemo(() => {
    if (!selectedMessage?.html_body) return { html: '', blockedCount: 0 };
    return sanitizeEmailHtml(selectedMessage.html_body, loadRemoteImages);
  }, [selectedMessage?.html_body, loadRemoteImages]);

  if (needsLogin) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-slate-950 p-4 text-slate-100">
        <form
          onSubmit={handleLoginSubmit}
          className="w-full max-w-md space-y-5 rounded-2xl border border-slate-800 bg-slate-900 p-7 shadow-2xl"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 shadow-lg shadow-indigo-600/30">
              <Lock className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-white">Sign in to OuranaMail</h1>
              <p className="text-xs text-slate-400">
                Enter your <code className="text-indigo-300">OURANAMAIL_ADMIN_TOKEN</code> to unlock
                the mailbox and AI Approval Queue.
              </p>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">Admin Token</label>
            <input
              type="password"
              required
              autoFocus
              value={loginInput}
              onChange={(e) => setLoginInput(e.target.value)}
              placeholder="••••••••••••••••••••"
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white outline-none focus:border-indigo-500"
            />
          </div>

          {loginError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {loginError}
            </div>
          )}

          <button
            type="submit"
            disabled={loggingIn || !loginInput.trim()}
            className="w-full rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {loggingIn ? 'Verifying...' : 'Sign In'}
          </button>
        </form>
      </div>
    );
  }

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
          {health?.admin_auth_required && (
            <button
              onClick={handleSignOut}
              title="Sign out"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <LogOut className="h-4 w-4" />
            </button>
          )}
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
              {
                id: 'inbox',
                label: 'Inbox',
                icon: Inbox,
                count: messages.filter((m) => !m.is_read).length,
              },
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
              {
                id: 'tokens',
                label: 'Settings & AI Plugins',
                icon: KeyRound,
                count:
                  pendingPairings.length > 0
                    ? pendingPairings.length
                    : tokens.filter((t) => !t.revoked_at).length,
                highlight: pendingPairings.length > 0,
              },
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
            pendingPairings={pendingPairings}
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
                            {formatInTimeZone(m.received_at)}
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
                        <div className="flex shrink-0 items-center gap-1">
                          {(item.attachments?.length ?? 0) > 0 && (
                            <span
                              title={`${item.attachments!.length} attachment(s)`}
                              className="inline-flex items-center gap-0.5 rounded-full bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-300"
                            >
                              <Paperclip className="h-2.5 w-2.5" />
                              {item.attachments!.length}
                            </span>
                          )}
                          {item.bcc_addr && item.bcc_addr.trim() !== '' && (
                            <span className="rounded-full bg-amber-500/25 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-300">
                              BCC
                            </span>
                          )}
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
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
                      </div>
                      <div className="mt-1 truncate text-xs text-slate-300">{item.subject}</div>
                      <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
                        <span>by {item.created_by}</span>
                        <span>
                          {item.scheduled_for
                            ? `Sched: ${formatInTimeZone(item.scheduled_for, item.timezone)}`
                            : formatInTimeZone(item.created_at)}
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
                <div className="mx-auto w-full max-w-3xl space-y-4">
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
                        {selectedMessage.cc_addr && (
                          <div>
                            <span className="text-slate-500">Cc:</span> {selectedMessage.cc_addr}
                          </div>
                        )}
                        <div>
                          <span className="text-slate-500">Received:</span>{' '}
                          {formatInTimeZone(selectedMessage.received_at)}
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

                  {sanitizedEmail.blockedCount > 0 && !loadRemoteImages && (
                    <div className="flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
                      <span className="inline-flex items-center gap-2">
                        <ImageOff className="h-4 w-4 text-amber-400" />
                        Blocked {sanitizedEmail.blockedCount} remote resource(s) to prevent tracking
                        pixels.
                      </span>
                      <button
                        onClick={() => setLoadRemoteImages(true)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-1 font-semibold text-amber-100 hover:bg-amber-500/30"
                      >
                        <Eye className="h-3.5 w-3.5" /> Load images
                      </button>
                    </div>
                  )}

                  {sanitizedEmail.html ? (
                    <iframe
                      title="Email content"
                      sandbox="allow-popups allow-popups-to-escape-sandbox"
                      srcDoc={`<style>body{font-family:system-ui,sans-serif;color:#e2e8f0;background:#0f172a;padding:16px;line-height:1.6;}a{color:#818cf8;}</style>${sanitizedEmail.html}`}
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
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-md bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-indigo-300">
                          {selectedOutbox.created_by}
                        </span>
                        <span className="text-xs text-slate-400">
                          Target time:{' '}
                          {selectedOutbox.scheduled_for
                            ? `${formatInTimeZone(
                                selectedOutbox.scheduled_for,
                                selectedOutbox.timezone
                              )} (${selectedOutbox.timezone})`
                            : 'Not scheduled yet'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {(selectedOutbox.status === 'pending_approval' ||
                        selectedOutbox.status === 'draft') && (
                        <>
                          <button
                            onClick={() => {
                              if (!selectedOutbox.scheduled_for) {
                                setShowApproveScheduler(true);
                                return;
                              }
                              void saveAndApprove(selectedOutbox, { send_now: false });
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> Approve & Schedule
                          </button>
                          <button
                            onClick={() => {
                              void saveAndApprove(selectedOutbox, { send_now: true });
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
                          >
                            <Send className="h-3.5 w-3.5" /> Send Now
                          </button>
                          <button
                            onClick={async () => {
                              await api.rejectOutbox(selectedOutbox.id);
                              flash('Rejected proposal.');
                              await refreshAll();
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/10"
                          >
                            <XCircle className="h-3.5 w-3.5" /> Reject
                          </button>
                        </>
                      )}
                      {selectedOutbox.status === 'scheduled' && (
                        <button
                          onClick={async () => {
                            await api.rejectOutbox(selectedOutbox.id, 'Cancelled before send');
                            flash('Cancelled scheduled email.');
                            await refreshAll();
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/10"
                        >
                          <XCircle className="h-3.5 w-3.5" /> Cancel Schedule
                        </button>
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

                  {/* Past-due confirmation dialog OR draft schedule picker */}
                  {(showApproveScheduler || pastDuePrompt) && (
                    <div
                      className={`space-y-3 rounded-xl border p-4 ${
                        pastDuePrompt
                          ? 'border-amber-500/50 bg-amber-500/10'
                          : 'border-indigo-500/40 bg-indigo-500/10'
                      }`}
                    >
                      <div className="flex items-center gap-2 text-xs font-semibold text-white">
                        {pastDuePrompt && <AlertTriangle className="h-4 w-4 text-amber-400" />}
                        {pastDuePrompt
                          ? 'This time has passed. Send now or pick a new time?'
                          : 'Choose a delivery time to approve & schedule this draft:'}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {(['America/New_York', 'America/Chicago', 'America/Los_Angeles'] as const).map(
                          (tz) => (
                            <button
                              key={tz}
                              type="button"
                              onClick={() => {
                                setApproveTimezone(tz);
                                setApproveLocalTime(nextMorningInZone(tz, 8, 30));
                              }}
                              className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-400"
                            >
                              Tomorrow 8:30 AM{' '}
                              {tz === 'America/New_York'
                                ? 'ET'
                                : tz === 'America/Chicago'
                                ? 'CT'
                                : 'PT'}
                            </button>
                          )
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <input
                          type="datetime-local"
                          value={approveLocalTime}
                          onChange={(e) => setApproveLocalTime(e.target.value)}
                          className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                        />
                        <select
                          value={approveTimezone}
                          onChange={(e) => setApproveTimezone(e.target.value)}
                          className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                        >
                          {COMMON_TIMEZONES.map((tz) => (
                            <option key={tz.id} value={tz.id}>
                              {tz.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      {approvePreview && (
                        <div className="space-y-1">
                          <p className="text-xs text-indigo-200">
                            Will send at{' '}
                            <span className="font-semibold">{approvePreview.localPreview}</span>{' '}
                            your local time
                          </p>
                          {approvePreview.dstGapWarning && (
                            <p className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 text-xs text-amber-200">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              {approvePreview.dstGapWarning}
                            </p>
                          )}
                        </div>
                      )}
                      <div className="flex flex-wrap gap-2">
                        {pastDuePrompt && (
                          <button
                            type="button"
                            onClick={() => {
                              void saveAndApprove(selectedOutbox, {
                                send_now: false,
                                confirm_send_now: true,
                              });
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                          >
                            <Send className="h-3.5 w-3.5" /> Send Now
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={!approvePreview}
                          onClick={() => {
                            if (!approvePreview) return;
                            void saveAndApprove(selectedOutbox, {
                              send_now: false,
                              scheduled_for: approvePreview.utcIso,
                              timezone: approveTimezone,
                            });
                          }}
                          className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                        >
                          {pastDuePrompt ? 'Schedule New Time' : 'Confirm Schedule'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowApproveScheduler(false);
                            setPastDuePrompt(false);
                          }}
                          className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedOutbox.error_message && (
                    <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
                      Error / Note: {selectedOutbox.error_message}
                    </div>
                  )}

                  {selectedOutbox.smtp_message_id && (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-300">
                      Delivered at {formatInTimeZone(selectedOutbox.sent_at)} • SMTP Message-ID:{' '}
                      <code>{selectedOutbox.smtp_message_id}</code>
                    </div>
                  )}

                  {/* All Recipients (To, CC, BCC) + Subject + Body */}
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="sm:col-span-2">
                        <label className="mb-1 block text-xs text-slate-400">To</label>
                        <input
                          value={editTo}
                          disabled={
                            selectedOutbox.status === 'sent' || selectedOutbox.status === 'sending'
                          }
                          onChange={(e) => setEditTo(e.target.value)}
                          className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2 text-sm text-white outline-none focus:border-indigo-500 disabled:opacity-60"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-slate-400">CC</label>
                        <input
                          value={editCc}
                          disabled={
                            selectedOutbox.status === 'sent' || selectedOutbox.status === 'sending'
                          }
                          onChange={(e) => setEditCc(e.target.value)}
                          placeholder="(none)"
                          className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2 text-sm text-white outline-none focus:border-indigo-500 disabled:opacity-60"
                        />
                      </div>
                      <div>
                        <div className="mb-1 flex items-center justify-between">
                          <label
                            className={`text-xs font-medium ${
                              editBcc.trim() ? 'text-amber-300' : 'text-slate-400'
                            }`}
                          >
                            BCC
                          </label>
                          {editBcc.trim() && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-300">
                              <AlertTriangle className="h-3 w-3" /> Hidden BCC Present
                            </span>
                          )}
                        </div>
                        <input
                          value={editBcc}
                          disabled={
                            selectedOutbox.status === 'sent' || selectedOutbox.status === 'sending'
                          }
                          onChange={(e) => setEditBcc(e.target.value)}
                          placeholder="(none)"
                          className={`w-full rounded-xl border px-3.5 py-2 text-sm outline-none disabled:opacity-60 ${
                            editBcc.trim()
                              ? 'border-amber-500/70 bg-amber-500/15 text-amber-100 focus:border-amber-400'
                              : 'border-slate-800 bg-slate-900 text-white focus:border-indigo-500'
                          }`}
                        />
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-xs text-slate-400">Subject</label>
                      <input
                        value={editSubject}
                        disabled={
                          selectedOutbox.status === 'sent' || selectedOutbox.status === 'sending'
                        }
                        onChange={(e) => setEditSubject(e.target.value)}
                        className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-white outline-none focus:border-indigo-500 disabled:opacity-60"
                      />
                    </div>

                    {/* Attachments Bar */}
                    <div
                      className={`rounded-xl border p-3.5 ${
                        (selectedOutbox.attachments?.length ?? 0) > 0
                          ? 'border-emerald-500/35 bg-emerald-500/5'
                          : 'border-slate-800 bg-slate-900/60'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs">
                          <Paperclip
                            className={`h-3.5 w-3.5 ${
                              (selectedOutbox.attachments?.length ?? 0) > 0
                                ? 'text-emerald-400'
                                : 'text-slate-400'
                            }`}
                          />
                          <span className="font-semibold text-slate-200">
                            Attachments ({selectedOutbox.attachments?.length ?? 0})
                          </span>
                          {(selectedOutbox.attachments?.length ?? 0) > 0 && (
                            <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                              {selectedOutbox.status === 'sent'
                                ? 'Sent with email'
                                : 'Attached automatically — ready to send'}
                            </span>
                          )}
                        </div>
                        {selectedOutbox.status !== 'sent' &&
                          selectedOutbox.status !== 'sending' && (
                            <>
                              <input
                                ref={outboxFileInputRef}
                                type="file"
                                multiple
                                className="hidden"
                                onChange={(e) =>
                                  void handleUploadOutboxAttachments(
                                    selectedOutbox.id,
                                    e.target.files
                                  )
                                }
                              />
                              <button
                                type="button"
                                disabled={attachmentBusy}
                                onClick={() => outboxFileInputRef.current?.click()}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-indigo-500 hover:text-white disabled:opacity-50"
                              >
                                <Paperclip className="h-3 w-3" />
                                {attachmentBusy ? 'Updating...' : '+ Add File'}
                              </button>
                            </>
                          )}
                      </div>

                      {(selectedOutbox.attachments?.length ?? 0) > 0 ? (
                        <div className="mt-2.5 space-y-2">
                          {selectedOutbox.attachments!.map((att) => (
                            <div
                              key={att.id}
                              className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/90 px-3 py-2"
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <FileText className="h-4 w-4 shrink-0 text-indigo-400" />
                                <div className="min-w-0">
                                  <div className="truncate text-xs font-medium text-white">
                                    {att.filename}
                                  </div>
                                  <div className="text-[11px] text-slate-400">
                                    {formatFileSize(att.size_bytes)} • {att.content_type}
                                  </div>
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {PREVIEWABLE_MIMES.has(att.content_type) && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleOpenOrDownloadAttachment(
                                        selectedOutbox.id,
                                        att,
                                        true
                                      )
                                    }
                                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] font-medium text-indigo-200 hover:border-indigo-500 hover:bg-indigo-500/10"
                                    title="Preview in new tab"
                                  >
                                    <ExternalLink className="h-3 w-3" /> Preview
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleOpenOrDownloadAttachment(
                                      selectedOutbox.id,
                                      att,
                                      false
                                    )
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                                  title="Download attachment"
                                >
                                  <Download className="h-3 w-3" /> Download
                                </button>
                                {selectedOutbox.status !== 'sent' &&
                                  selectedOutbox.status !== 'sending' && (
                                    <button
                                      type="button"
                                      disabled={attachmentBusy}
                                      onClick={() =>
                                        void handleRemoveOutboxAttachment(
                                          selectedOutbox.id,
                                          att
                                        )
                                      }
                                      className="rounded-md p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-50"
                                      title="Remove attachment"
                                    >
                                      <X className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="mt-1.5 text-[11px] text-slate-500">
                          No files attached. AI agents connected via MCP can attach files
                          automatically, or click &ldquo;+ Add File&rdquo; above.
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">Body</label>
                      <textarea
                        rows={11}
                        value={editBody}
                        disabled={
                          selectedOutbox.status === 'sent' || selectedOutbox.status === 'sending'
                        }
                        onChange={(e) => setEditBody(e.target.value)}
                        className="w-full rounded-xl border border-slate-800 bg-slate-900 p-4 text-sm leading-relaxed text-slate-100 outline-none focus:border-indigo-500 disabled:opacity-60"
                      />
                    </div>
                    {selectedOutbox.status !== 'sent' && selectedOutbox.status !== 'sending' && (
                      <button
                        onClick={async () => {
                          await api.updateOutbox(selectedOutbox.id, {
                            to_addr: editTo,
                            cc_addr: editCc,
                            bcc_addr: editBcc,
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
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-800 bg-slate-900">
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
