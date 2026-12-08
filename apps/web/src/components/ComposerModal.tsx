import { useMemo, useRef, useState } from 'react';
import { X, Send, Clock, Save, AlertTriangle, Paperclip, FileText } from 'lucide-react';
import { api, fileToBase64Attachment, formatFileSize } from '../lib/api';
import {
  COMMON_TIMEZONES,
  formatLocalTimePreview,
  nextMorningInZone,
  zonedWallTimeToUtcIsoWithInfo,
} from '../lib/timezone';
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

export function ComposerModal({
  accounts,
  defaultAccountId,
  initialTo = '',
  initialSubject = '',
  initialBody = '',
  onClose,
  onDone,
}: Props) {
  const defaultTz = useMemo(() => {
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return browserTz || 'America/Chicago';
  }, []);

  const [accountId, setAccountId] = useState(defaultAccountId || accounts[0]?.id || '');
  const [toAddr, setToAddr] = useState(initialTo);
  const [ccAddr, setCcAddr] = useState('');
  const [bccAddr, setBccAddr] = useState('');
  const [subject, setSubject] = useState(initialSubject);
  const [bodyText, setBodyText] = useState(initialBody);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [timezone, setTimezone] = useState(defaultTz);
  const [scheduleLocal, setScheduleLocal] = useState(() =>
    nextMorningInZone(defaultTz, 8, 30)
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleFilesSelected = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setStagedFiles((prev) => {
      const next = [...prev];
      for (const f of Array.from(files)) {
        if (next.length >= 10) break;
        next.push(f);
      }
      return next;
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const timezoneOptions = useMemo(() => {
    const exists = COMMON_TIMEZONES.some((z) => z.id === timezone);
    return exists
      ? COMMON_TIMEZONES
      : [{ id: timezone, label: `${timezone} (Local)` }, ...COMMON_TIMEZONES];
  }, [timezone]);

  const scheduledUtcPreview = useMemo(() => {
    if (!scheduleEnabled || !scheduleLocal) return null;
    try {
      const { utcIso, dstGapWarning } = zonedWallTimeToUtcIsoWithInfo(
        scheduleLocal,
        timezone
      );
      return {
        utcIso,
        dstGapWarning,
        localPreview: formatLocalTimePreview(utcIso),
      };
    } catch {
      return null;
    }
  }, [scheduleEnabled, scheduleLocal, timezone]);

  const applyZonePreset = (tz: string) => {
    setTimezone(tz);
    setScheduleLocal(nextMorningInZone(tz, 8, 30));
  };

  const submit = async (mode: 'draft' | 'schedule' | 'send_now') => {
    if (!accountId) {
      setError('Please connect an email account first.');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      let scheduledIso: string | null = null;
      if (mode === 'schedule') {
        scheduledIso = zonedWallTimeToUtcIsoWithInfo(scheduleLocal, timezone).utcIso;
      }
      const attachments =
        stagedFiles.length > 0
          ? await Promise.all(stagedFiles.map((f) => fileToBase64Attachment(f)))
          : undefined;
      await api.createOutbox({
        account_id: accountId,
        to_addr: toAddr,
        cc_addr: ccAddr,
        bcc_addr: bccAddr,
        subject,
        body_text: bodyText,
        mode,
        scheduled_for: scheduledIso,
        timezone,
        attachments,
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
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-6 py-4">
          <h2 className="text-base font-semibold text-white">New Email</h2>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 overflow-y-auto p-6">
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
            <div className="col-span-3">
              <label className="mb-1 block text-xs font-medium text-slate-400">To</label>
              <input
                value={toAddr}
                onChange={(e) => setToAddr(e.target.value)}
                placeholder="recipient@university.edu"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div className="col-span-1 sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-400">Cc</label>
              <input
                value={ccAddr}
                onChange={(e) => setCcAddr(e.target.value)}
                placeholder="optional@domain.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>
            <div className="col-span-2 sm:col-span-1">
              <label className="mb-1 block text-xs font-medium text-slate-400">Bcc</label>
              <input
                value={bccAddr}
                onChange={(e) => setBccAddr(e.target.value)}
                placeholder="optional-bcc@domain.com"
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

          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <Paperclip className="h-3.5 w-3.5 text-indigo-400" />
                Attachments {stagedFiles.length > 0 ? `(${stagedFiles.length})` : ''}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => handleFilesSelected(e.target.files)}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-indigo-500 hover:text-white"
              >
                <Paperclip className="h-3 w-3" /> Attach Files
              </button>
            </div>
            {stagedFiles.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-2">
                {stagedFiles.map((file, idx) => (
                  <span
                    key={`${file.name}-${file.size}-${idx}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-xs text-indigo-100"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-300" />
                    <span className="max-w-[200px] truncate">{file.name}</span>
                    <span className="text-[11px] text-slate-400">
                      ({formatFileSize(file.size)})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setStagedFiles((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                      title="Remove attachment"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Message</label>
            <textarea
              rows={8}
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
                Server-Side Schedule Send (converted accurately in selected IANA timezone)
              </label>
            </div>
            {scheduleEnabled && (
              <div className="mt-3 space-y-2.5">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => applyZonePreset('America/New_York')}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500"
                  >
                    Tomorrow 8:30 AM ET
                  </button>
                  <button
                    type="button"
                    onClick={() => applyZonePreset('America/Chicago')}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500"
                  >
                    Tomorrow 8:30 AM CT
                  </button>
                  <button
                    type="button"
                    onClick={() => applyZonePreset('America/Los_Angeles')}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-indigo-500"
                  >
                    Tomorrow 8:30 AM PT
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
                    {timezoneOptions.map((tz) => (
                      <option key={tz.id} value={tz.id}>
                        {tz.label}
                      </option>
                    ))}
                  </select>
                </div>
                {scheduledUtcPreview && (
                  <div className="space-y-1">
                    <p className="text-xs text-indigo-300">
                      Will send at{' '}
                      <span className="font-semibold">{scheduledUtcPreview.localPreview}</span>{' '}
                      your local time
                    </p>
                    {scheduledUtcPreview.dstGapWarning && (
                      <p className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                        {scheduledUtcPreview.dstGapWarning}
                      </p>
                    )}
                  </div>
                )}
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
                  disabled={submitting || !scheduledUtcPreview}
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
