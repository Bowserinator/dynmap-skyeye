/**
 * Time constants, local timestamp formatting/parsing, and Minecraft server clock helpers.
 */

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
export const MIN_TIMELINE_SPAN_MS = 30 * SECOND_MS;

const TICKS_PER_DAY = 24_000;
const TICK_DAY_OFFSET = 6_000;
const MINUTES_PER_DAY = 1_440;
const COMPACT_DATETIME_RE = /^(\d{4})(\d{2})(\d{2})\.(\d{2})(\d{2})(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDateStamp(ms: number, timeZone?: string): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp: ${ms}`);
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}${month}${day}`;
}

export function formatLocalDateTime(
  ms: number,
  options?: { locale?: string; timeZone?: string }
): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp: ${ms}`);
  }
  const stamp = formatLocalDateStamp(ms, options?.timeZone);
  const localeTime = date.toLocaleTimeString(options?.locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: options?.timeZone,
  });
  return `${stamp} ${localeTime}`;
}

export function formatCompactDateTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid timestamp: ${ms}`);
  }
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function parseCompactDateTime(raw: string): number | null {
  const match = COMPACT_DATETIME_RE.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }
  return date.getTime();
}

export interface ServerTimeInfo {
  ticks: number;
  normalizedTicks: number;
  day: number;
  hours: number;
  minutes: number;
  clock: string;
  phase: 'day' | 'dusk' | 'night' | 'dawn';
}

export function formatServerTime(serverTicks: number): ServerTimeInfo {
  const safeTicks = Number.isFinite(serverTicks) ? Math.max(0, Math.floor(serverTicks)) : 0;
  const day = Math.floor(safeTicks / TICKS_PER_DAY);
  const normalizedTicks = safeTicks % TICKS_PER_DAY;

  const totalMinutes = Math.floor(
    ((normalizedTicks + TICK_DAY_OFFSET) % TICKS_PER_DAY) * (MINUTES_PER_DAY / TICKS_PER_DAY)
  );
  const hours = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  const clock = `${pad2(hours)}:${pad2(minutes)}`;

  let phase: ServerTimeInfo['phase'] = 'day';
  if (normalizedTicks >= 12_000 && normalizedTicks < 13_800) {
    phase = 'dusk';
  } else if (normalizedTicks >= 13_800 && normalizedTicks < 22_200) {
    phase = 'night';
  } else if (normalizedTicks >= 22_200) {
    phase = 'dawn';
  }

  return {
    ticks: safeTicks,
    normalizedTicks,
    day,
    hours,
    minutes,
    clock,
    phase,
  };
}

export function formatCompactDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / SECOND_MS));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
