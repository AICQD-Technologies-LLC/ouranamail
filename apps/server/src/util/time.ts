export const STRICT_ISO_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))?$/;

export const DEFAULT_TIMEZONE = 'America/Chicago';
export const MAX_PAST_SKEW_MS = 5 * 60_000;

export function isValidIanaTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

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

function validateCalendarParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): void {
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new Error('Invalid date/time component range.');
  }
  // Ensure no calendar rollover (e.g. Feb 30 -> Mar 2)
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${year}-${month}-${day}`);
  }
}

/**
 * Converts a wall-clock ISO string without offset (`YYYY-MM-DDTHH:mm[:ss[.sss]]`)
 * interpreted in the given IANA timezone into a canonical UTC ISO-8601 string,
 * completely independent of process.env.TZ.
 */
export function zonedWallTimeToUtcIso(
  localWallTime: string,
  timeZone = DEFAULT_TIMEZONE
): string {
  if (!isValidIanaTimeZone(timeZone)) {
    throw new Error(`Invalid IANA timezone: '${timeZone}'`);
  }
  const match = STRICT_ISO_REGEX.exec(localWallTime.trim());
  if (!match || match[8]) {
    throw new Error(`Expected offset-less ISO-8601 wall time, got '${localWallTime}'`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;

  validateCalendarParts(year, month, day, hour, minute, second);

  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const offset1 = getTimeZoneOffsetMs(new Date(guessUtc), timeZone);
  const candidate1 = guessUtc - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(candidate1), timeZone);
  const finalUtc = guessUtc - offset2;
  return new Date(finalUtc).toISOString();
}

/**
 * Strictly parses an ISO-8601 timestamp matching STRICT_ISO_REGEX.
 * - If Z or ±HH:MM is present, validates the offset & calendar date and returns UTC ISO.
 * - If no Z/offset is present, interprets the wall-clock time in `timeZone` (validated IANA zone).
 * Rejects loose Date.parse inputs like "December 7" or invalid calendar dates.
 */
export function parseStrictScheduledFor(
  raw: string,
  timeZone = DEFAULT_TIMEZONE
): string {
  const trimmed = raw.trim();
  const match = STRICT_ISO_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid scheduled_for format: '${raw}'. Must be ISO-8601 (YYYY-MM-DDTHH:mm[:ss[.sss]][Z|±HH:MM]).`
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  const zonePart = match[8];

  validateCalendarParts(year, month, day, hour, minute, second);

  if (!zonePart) {
    return zonedWallTimeToUtcIso(trimmed, timeZone);
  }

  if (zonePart === 'Z') {
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms)).toISOString();
  }

  const sign = match[9] === '-' ? -1 : 1;
  const offHours = Number(match[10]);
  const offMinutes = Number(match[11]);
  if (offHours > 23 || offMinutes > 59) {
    throw new Error(`Invalid UTC offset in '${raw}'.`);
  }
  const offsetMs = sign * (offHours * 60 + offMinutes) * 60_000;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
  return new Date(utcMs).toISOString();
}

export function isTooFarInPast(utcIso: string, nowMs = Date.now()): boolean {
  return Date.parse(utcIso) < nowMs - MAX_PAST_SKEW_MS;
}
