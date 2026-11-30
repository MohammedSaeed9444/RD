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
