import type { InboxBucket, InboxItem } from './types';

export const BUCKET_LABEL: Record<InboxBucket, string> = { 'needs-you': 'Needs you', waiting: 'Waiting on agent', nothing: 'Nothing pending', stale: 'Stale' };

/** Threads that wait on the human: the agent replied, or says it fixed it. */
export const needsYouOf = (r: InboxItem): number => r.threadStates.awaitingHuman + r.threadStates.verifyResolution;

const DAY_MS = 86_400_000;

/** The date-divider groups of a section, newest first. */
export const DAY_GROUPS = ['today', 'yesterday', 'week', 'month', 'older'] as const;
export type DayGroup = (typeof DAY_GROUPS)[number];
export const DAY_LABEL: Record<DayGroup, string> = { today: 'Today', yesterday: 'Yesterday', week: 'Earlier this week', month: 'Earlier this month', older: 'Older' };

/**
 * The week starts on Monday (ISO 8601), fixed rather than taken from the locale so the groups are the same everywhere. Epoch day 0 was a Thursday.
 * Documentation only: nothing reads this constant. Changing the week start means changing `DAYS_SINCE_WEEK_START_AT_EPOCH`; tests pin Monday.
 */
export const WEEK_START = 'Monday';
const DAYS_SINCE_WEEK_START_AT_EPOCH = 3;

/** Maps an instant to its civil calendar day in `timeZone` (default: the runtime's zone) as an integer day number, so day arithmetic never meets DST. */
export function localDay(timeZone?: string): (ms: number) => number {
  const fmt = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
  return (ms) => {
    const part = (type: string) => Number(fmt.formatToParts(ms).find((p) => p.type === type)?.value);
    return Date.UTC(part('year'), part('month') - 1, part('day')) / DAY_MS;
  };
}

/** The group of day number `d` seen on day number `t`; the first match wins, which makes the groups contiguous, non-overlapping intervals in descending day order. */
export function dayGroup(d: number, t: number): DayGroup {
  if (d >= t) return 'today'; // includes future timestamps (clock skew)
  if (d === t - 1) return 'yesterday';
  const weekStart = t - ((((t + DAYS_SINCE_WEEK_START_AT_EPOCH) % 7) + 7) % 7);
  if (d >= weekStart) return 'week';
  const today = new Date(t * DAY_MS);
  if (d >= Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) / DAY_MS) return 'month';
  return 'older';
}

export interface DayRun { group: DayGroup; items: InboxItem[] }
export interface InboxSection { bucket: InboxBucket; items: InboxItem[]; days: DayRun[] | null }

/**
 * The rows in sections by their served `bucket`, in order of first appearance; there are no empty sections. Inside a section rows are sorted
 * by the viewer-local calendar day of `lastActivityAt`, newest first. The sort is stable, so within a day the served order (`compareRows`:
 * urgency, then `lastActivityAt`, then id) is kept: this relies on the server's order. `days` splits `items` into date-group runs, or is
 * null when the section shows no dividers (Stale, or fewer than two groups). Does not mutate `items`.
 */
export function groupInbox(items: InboxItem[], now: number, timeZone?: string): InboxSection[] {
  const dayOf = localDay(timeZone);
  const today = dayOf(now);
  const sections = new Map<InboxBucket, { row: InboxItem; day: number }[]>();
  for (const row of items) sections.set(row.bucket, [...(sections.get(row.bucket) ?? []), { row, day: dayOf(Date.parse(row.lastActivityAt)) }]);
  return [...sections].map(([bucket, tagged]) => {
    const sorted = [...tagged].sort((a, b) => b.day - a.day);
    const runs: DayRun[] = [];
    for (const { row, day } of sorted) {
      const group = dayGroup(day, today);
      const last = runs[runs.length - 1];
      if (last?.group === group) last.items.push(row);
      else runs.push({ group, items: [row] });
    }
    return { bucket, items: sorted.map((t) => t.row), days: bucket === 'stale' || runs.length < 2 ? null : runs };
  });
}
