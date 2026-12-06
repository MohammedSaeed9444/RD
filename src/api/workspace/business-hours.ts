import { z } from 'zod';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use 24-hour HH:MM');
const range = z.object({ start: time, end: time }).refine((r) => r.start < r.end, 'start must be before end');

/**
 * Weekly opening hours in the workspace's own time zone, e.g.
 * { timezone: 'Asia/Dubai', days: { mon: [{ start: '09:00', end: '17:00' }], ... } }.
 * A day that is missing or empty is closed. null means always open.
 */
export const businessHoursSchema = z.object({
  timezone: z.string().refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'unknown time zone'),
  days: z.object(Object.fromEntries(DAYS.map((d) => [d, z.array(range).max(4).optional()])) as Record<Day, z.ZodOptional<z.ZodArray<typeof range>>>),
});

export type BusinessHours = z.infer<typeof businessHoursSchema>;

/** True when `at` falls inside the opening hours, read in their time zone. */
export function isWithinHours(hours: BusinessHours | null | undefined, at = new Date()): boolean {
  if (!hours) return true;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: hours.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = get('weekday').toLowerCase().slice(0, 3) as Day;
  const now = `${get('hour')}:${get('minute')}`;
  return (hours.days[day] ?? []).some((r) => r.start <= now && now < r.end);
}

// ------------------------------------------------------------------ time inside business hours

const partsCache = new Map<string, Intl.DateTimeFormat>();
function zoneParts(at: number, timeZone: string) {
  let f = partsCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    partsCache.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, ss: +p.second };
}

/** Milliseconds the zone is ahead of UTC at that instant. */
function zoneOffset(at: number, timeZone: string) {
  const p = zoneParts(at, timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(at / 1000) * 1000;
}

/** The instant a wall-clock time happens in a zone (the later one if a clock change skips it). */
export function zonedTimeToUtc(y: number, m: number, d: number, hh: number, mm: number, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const first = guess - zoneOffset(guess, timeZone);
  return guess - zoneOffset(first, timeZone);
}

/** Local calendar date "YYYY-MM-DD" of an instant in a zone. */
export function localDate(at: number, timeZone: string): string {
  const p = zoneParts(at, timeZone);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** Midnight at the start of a local date, as an instant. */
export function localMidnight(date: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return zonedTimeToUtc(y, m, d, 0, 0, timeZone);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * Counts seconds between two instants, but only those inside opening hours.
 * Without opening hours (always open) it is plain elapsed time. Build one per
 * report: it remembers each day's opening times.
 */
export function businessClock(hours: BusinessHours | null | undefined) {
  const days = new Map<string, Array<[number, number]>>();
  const openings = (date: string) => {
    let r = days.get(date);
    if (!r) {
      const [y, m, d] = date.split('-').map(Number);
      const day = DAYS[(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7];
      r = (hours!.days[day] ?? []).map((x) => {
        const [sh, sm] = x.start.split(':').map(Number);
        const [eh, em] = x.end.split(':').map(Number);
        return [zonedTimeToUtc(y, m, d, sh, sm, hours!.timezone), zonedTimeToUtc(y, m, d, eh, em, hours!.timezone)] as [number, number];
      });
      days.set(date, r);
    }
    return r;
  };
  return function seconds(from: number, to: number): number {
    if (to <= from) return 0;
    if (!hours) return Math.round((to - from) / 1000);
    let total = 0;
    const last = localDate(to, hours.timezone);
    for (let date = localDate(from, hours.timezone), guard = 0; guard < 800; date = addDays(date, 1), guard++) {
      for (const [a, b] of openings(date)) total += Math.max(0, Math.min(b, to) - Math.max(a, from));
      if (date === last) break;
    }
    return Math.round(total / 1000);
  };
}
