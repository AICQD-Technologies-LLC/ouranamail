export const COMMON_TIMEZONES = [
  { id: 'America/New_York', label: 'America/New_York (ET)' },
  { id: 'America/Chicago', label: 'America/Chicago (CT)' },
  { id: 'America/Denver', label: 'America/Denver (MT)' },
  { id: 'America/Los_Angeles', label: 'America/Los_Angeles (PT)' },
  { id: 'UTC', label: 'UTC' },
] as const;

function getZoneParts(date: Date, timeZone: string) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(date);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function getTimeZoneOffsetMs(utcDate: Date, timeZone: string): number {
  const p = getZoneParts(utcDate, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - utcDate.getTime();
}

/**
 * Converts a wall-clock `YYYY-MM-DDTHH:mm` value interpreted in the given IANA timezone
 * into a canonical UTC ISO-8601 string (correctly handles DST transitions).
 */
export function zonedWallTimeToUtcIso(localDateTime: string, timeZone: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    localDateTime.trim()
  );
  if (!match) {
    throw new Error(`Invalid datetime-local value: ${localDateTime}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;

  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = getTimeZoneOffsetMs(new Date(guessUtc), timeZone);
  const candidate1 = guessUtc - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(candidate1), timeZone);
  const finalUtc = guessUtc - offset2;
  return new Date(finalUtc).toISOString();
}

/**
 * Computes tomorrow's `YYYY-MM-DDTHH:mm` wall-clock string in the target IANA timezone
 * regardless of the user's browser timezone.
 */
export function nextMorningInZone(
  timeZone: string,
  hour = 8,
  minute = 30,
  now = new Date()
): string {
  const todayInZone = getZoneParts(now, timeZone);
  const tomorrow = new Date(
    Date.UTC(todayInZone.year, todayInZone.month - 1, todayInZone.day + 1)
  );
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${tomorrow.getUTCFullYear()}-${pad(tomorrow.getUTCMonth() + 1)}-${pad(
    tomorrow.getUTCDate()
  )}T${pad(hour)}:${pad(minute)}`;
}

/**
 * Formats an ISO timestamp in a specific IANA timezone (with short zone label).
 */
export function formatInTimeZone(iso: string | null, timeZone?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return d.toLocaleString(undefined, {
      timeZone: timeZone || undefined,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  } catch {
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }
}

/**
 * Formats a UTC ISO timestamp in the user's browser local timezone for confirmation previews.
 */
export function formatLocalTimePreview(utcIso: string): string {
  const d = new Date(utcIso);
  if (Number.isNaN(d.getTime())) return 'Invalid time';
  return d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}
