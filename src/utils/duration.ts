import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS, WEEK_MS } from './time';

/**
 * Duration string parser supporting single and compound units.
 */

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: SECOND_MS,
  sec: SECOND_MS,
  secs: SECOND_MS,
  second: SECOND_MS,
  seconds: SECOND_MS,
  m: MINUTE_MS,
  min: MINUTE_MS,
  mins: MINUTE_MS,
  minute: MINUTE_MS,
  minutes: MINUTE_MS,
  h: HOUR_MS,
  hr: HOUR_MS,
  hrs: HOUR_MS,
  hour: HOUR_MS,
  hours: HOUR_MS,
  d: DAY_MS,
  day: DAY_MS,
  days: DAY_MS,
  w: WEEK_MS,
  week: WEEK_MS,
  weeks: WEEK_MS,
};

const DURATION_TOKEN_RE = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]+)\s*$/;
const COMPOUND_DURATION_RE = /(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/g;

export function parseDuration(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid numeric duration: ${String(input)}`);
    }
    return Math.round(input);
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Duration string cannot be empty');
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.round(Number(trimmed));
  }

  const singleMatch = DURATION_TOKEN_RE.exec(trimmed);
  if (singleMatch) {
    const amount = Number(singleMatch[1]);
    const factor = UNIT_MS[singleMatch[2].toLowerCase()];
    if (!factor) {
      throw new Error(`Unknown duration unit "${singleMatch[2]}" in "${input}"`);
    }
    return Math.round(amount * factor);
  }

  let total = 0;
  let consumed = '';
  for (const match of trimmed.matchAll(COMPOUND_DURATION_RE)) {
    const amount = Number(match[1]);
    const factor = UNIT_MS[match[2].toLowerCase()];
    if (!factor) {
      throw new Error(`Unknown duration unit "${match[2]}" in "${input}"`);
    }
    total += amount * factor;
    consumed += match[0];
  }

  if (consumed.replace(/\s+/g, '') !== trimmed.replace(/\s+/g, '') || total < 0) {
    throw new Error(`Invalid duration format: "${input}"`);
  }

  return Math.round(total);
}
