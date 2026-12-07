import { useState } from 'react';
import { X, Send, Clock, Save } from 'lucide-react';
import { api } from '../lib/api';
import { PublicAccount } from '../types';

interface Props {
  accounts: PublicAccount[];
  defaultAccountId?: string;
  initialTo?: string;
  initialSubject?: string;
  initialBody?: string;
  onClose: () => void;
  onDone: () => void;
}

function toLocalDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function nextMorningLocal(hour: number, minute = 30): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(hour, minute, 0, 0);
  return toLocalDateTimeInput(d);
}

export function ComposerModal({
  accounts,
  defaultAccountId,
  initialTo = '',
  initialSubject = '',
  initialBody = '',
  onClose,
  onDone,
}: Props) {
  const [accountId, setAccountId] = useState(defaultAccountId || accounts[0]?.id || '');
  const [toAddr, setToAddr] = useState(initialTo);
  const [ccAddr, setCcAddr] = useState('');
  const [subject, setSubject] = useState(initialSubject);
  const [bodyText, setBodyText] = useState(initialBody);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleLocal, setScheduleLocal] = useState(() => nextMorningLocal(8, 30));
  const [timezone, setTimezone] = useState(
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago'
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (mode: 'draft' | 'schedule' | 'send_now') => {
    if (!accountId) {
      setError('Please connect an email account first.');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const scheduledIso =
        mode === 'schedule' ? new Date(scheduleLocal).toISOString() : null;
      await api.createOutbox({
        account_id: accountId,
        to_addr: toAddr,
        cc_addr: ccAddr,
        subject,
        body_text: bodyText,
        mode,
        scheduled_for: scheduledIso,
        timezone,
      });
      onDone();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex w-full max-w-2xl flex-col rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <h2 className="text-base font-semibold text-white">New Email</h2>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-6">
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-3">
              <label className="mb-1 block text-xs font-medium text-slate-400">From</label>
              <select
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.display_name ? `${acc.display_name} <${acc.email}>` : acc.email} ({acc.label})
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-400">To</label>
              <input
                value={toAddr}
                onChange={(e) => setToAddr(e.target.value)}
                placeholder="recipient@university.edu"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Cc</label>
              <input
                value={ccAddr}
                onChange={(e) => setCcAddr(e.target.value)}
                placeholder="optional@domain.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Subject</label>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Subject line"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Message</label>
            <textarea
              rows={9}
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
              placeholder="Write your email..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 text-sm leading-relaxed text-white outline-none focus:border-indigo-500"
            />
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-xs font-medium text-slate-200">
                <input
                  type="checkbox"
                  checked={scheduleEnabled}
                  onChange={(e) => setScheduleEnabled(e.target.checked)}
                />
                <Clock className="h-3.5 w-3.5 text-indigo-400" />
                Server-Side Schedule Send (dispatches even if browser is closed)
              </label>
            </div>
            {scheduleEnabled && (
              <div className="mt-3 space-y-2.5">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setScheduleLocal(nextMorningLocal(7, 30))}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500"
                  >
                    Tomorrow 7:30 AM (8:30 ET)
                  </button>
                  <button
                    type="button"
                    onClick={() => setScheduleLocal(nextMorningLocal(8, 30))}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500"
                  >
                    Tomorrow 8:30 AM (CT)
                  </button>
                  <button
                    type="button"
                    onClick={() => setScheduleLocal(nextMorningLocal(10, 30))}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500"
                  >
                    Tomorrow 10:30 AM (8:30 PT)
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <input
                    type="datetime-local"
                    value={scheduleLocal}
                    onChange={(e) => setScheduleLocal(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white outline-none focus:border-indigo-500"
                  />
                  <select
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white outline-none focus:border-indigo-500"
                  >
                    <option value="America/New_York">America/New_York (ET)</option>
                    <option value="America/Chicago">America/Chicago (CT)</option>
                    <option value="America/Denver">America/Denver (MT)</option>
                    <option value="America/Los_Angeles">America/Los_Angeles (PT)</option>
                    <option value="UTC">UTC</option>
                  </select>
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between border-t border-slate-800 pt-4">
            <button
              type="button"
              disabled={submitting}
              onClick={() => submit('draft')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <Save className="h-3.5 w-3.5" /> Save Draft
            </button>

            <div className="flex gap-2">
              {scheduleEnabled ? (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => submit('schedule')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  <Clock className="h-3.5 w-3.5" />
                  {submitting ? 'Scheduling...' : 'Schedule Send'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => submit('send_now')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  {submitting ? 'Sending...' : 'Send Now'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
