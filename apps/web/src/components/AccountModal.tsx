import { useState } from 'react';
import { X, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';

interface Props {
  onClose: () => void;
  onCreated: () => void;
}

const PRESETS = [
  {
    name: 'Custom Domain (IMAP/SMTP)',
    imap_host: 'mail.yourdomain.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'mail.yourdomain.com',
    smtp_port: 465,
    smtp_secure: true,
  },
  {
    name: 'Gmail (App Password)',
    imap_host: 'imap.gmail.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.gmail.com',
    smtp_port: 465,
    smtp_secure: true,
  },
  {
    name: 'Outlook / Microsoft 365 (Not supported – requires OAuth)',
    imap_host: 'outlook.office365.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.office365.com',
    smtp_port: 587,
    smtp_secure: false,
    disabled: true,
  },
  {
    name: 'Fastmail',
    imap_host: 'imap.fastmail.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.fastmail.com',
    smtp_port: 465,
    smtp_secure: true,
  },
];

export function AccountModal({ onClose, onCreated }: Props) {
  const [label, setLabel] = useState('Work');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState(993);
  const [imapSecure, setImapSecure] = useState(true);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState(465);
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setImapHost(p.imap_host);
    setImapPort(p.imap_port);
    setImapSecure(p.imap_secure);
    setSmtpHost(p.smtp_host);
    setSmtpPort(p.smtp_port);
    setSmtpSecure(p.smtp_secure);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await api.createAccount({
        label,
        display_name: displayName,
        email,
        imap_host: imapHost,
        imap_port: Number(imapPort),
        imap_secure: imapSecure,
        smtp_host: smtpHost,
        smtp_port: Number(smtpPort),
        smtp_secure: smtpSecure,
        username: username || email,
        password,
      });
      onCreated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-xl rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-white">Connect Email Account (IMAP / SMTP)</h2>
            <p className="text-xs text-slate-400">
              Credentials are encrypted locally with AES-256-GCM and never exposed to AI tools.
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-6">
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((p) => {
              const isDisabled = 'disabled' in p && Boolean(p.disabled);
              return (
                <button
                  key={p.name}
                  type="button"
                  disabled={isDisabled}
                  onClick={() => !isDisabled && applyPreset(p)}
                  className={
                    isDisabled
                      ? 'cursor-not-allowed rounded-lg border border-slate-800 bg-slate-900/50 px-2.5 py-1 text-xs text-slate-500'
                      : 'rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500 hover:text-white'
                  }
                >
                  {p.name}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Account Label</label>
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                required
                placeholder="Work / AICQD"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Display Name</label>
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Alex Rivera"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Email Address</label>
              <input
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (!username) setUsername(e.target.value);
                }}
                required
                placeholder="you@yourdomain.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">Login Username</label>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                placeholder="you@yourdomain.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              Password or App Password
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              placeholder="••••••••••••••••"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
            />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-300">IMAP Host</label>
              <input
                value={imapHost}
                onChange={(e) => setImapHost(e.target.value)}
                required
                placeholder="mail.example.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">IMAP Port</label>
              <input
                type="number"
                value={imapPort}
                onChange={(e) => setImapPort(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-300">SMTP Host</label>
              <input
                value={smtpHost}
                onChange={(e) => setSmtpHost(e.target.value)}
                required
                placeholder="mail.example.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">SMTP Port</label>
              <input
                type="number"
                value={smtpPort}
                onChange={(e) => setSmtpPort(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div className="flex items-center gap-6 text-xs text-slate-300">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={imapSecure}
                onChange={(e) => setImapSecure(e.target.checked)}
                className="rounded border-slate-600"
              />
              IMAP SSL/TLS (993)
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={smtpSecure}
                onChange={(e) => setSmtpSecure(e.target.checked)}
                className="rounded border-slate-600"
              />
              SMTP SSL/TLS (465; uncheck for STARTTLS 587)
            </label>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between border-t border-slate-800 pt-4">
            <span className="inline-flex items-center gap-1.5 text-xs text-emerald-400">
              <ShieldCheck className="h-4 w-4" /> AES-256-GCM encrypted at rest
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Save Account'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
