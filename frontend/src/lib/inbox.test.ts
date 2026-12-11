import { expect, test } from 'vitest';
import { inboxItem } from '@/test/fixtures';
import { DAY_GROUPS, dayGroup, groupInbox, localDay, needsYouOf } from './inbox';

// Invariant: needsYouOf counts the two human-move states only.
test('needsYouOf sums awaiting-human and verify-resolution', () => {
  expect(needsYouOf(inboxItem({ threadStates: { awaitingHuman: 2, verifyResolution: 1, unsent: 5, awaitingAgent: 4 } }))).toBe(3);
});

const DAY = 86_400_000;
const day = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / DAY;
const NOW = Date.parse('2026-12-11T12:00:00Z'); // a Friday
const at = (iso: string, over: Parameters<typeof inboxItem>[0] = {}) => inboxItem({ lastActivityAt: iso, ...over });

// Invariant: Today/Yesterday take precedence over the week and month bounds; the week starts on Monday; Earlier this week may reach into the previous month.
test('dayGroup on edge days', () => {
  const g = (t: [number, number, number], d: [number, number, number], weekday: number) => {
    expect(new Date(day(...t) * DAY).getUTCDay()).toBe(weekday);
    return dayGroup(day(...d), day(...t));
  };
  expect([g([2026, 12, 7], [2026, 12, 6], 1), g([2026, 12, 7], [2026, 12, 5], 1), g([2026, 12, 7], [2026, 12, 1], 1), g([2026, 12, 7], [2026, 11, 30], 1)]).toEqual(['yesterday', 'month', 'month', 'older']);
  expect([g([2026, 12, 1], [2026, 11, 30], 2), g([2026, 12, 1], [2026, 11, 29], 2)]).toEqual(['yesterday', 'older']);
  expect([g([2026, 12, 2], [2026, 12, 1], 3), g([2026, 12, 2], [2026, 11, 30], 3), g([2026, 12, 2], [2026, 11, 29], 3)]).toEqual(['yesterday', 'week', 'older']);
  expect([g([2026, 12, 13], [2026, 12, 12], 0), g([2026, 12, 13], [2026, 12, 7], 0), g([2026, 12, 13], [2026, 12, 6], 0), g([2026, 12, 13], [2026, 11, 30], 0)]).toEqual(['yesterday', 'week', 'month', 'older']);
  expect([g([2027, 2, 1], [2027, 1, 31], 1), g([2027, 2, 1], [2027, 1, 30], 1)]).toEqual(['yesterday', 'older']);
  expect(g([2026, 12, 11], [2026, 12, 12], 5)).toBe('today');
});

// Invariant: no gap and no overlap on any day: the groups are contiguous intervals in DAY_GROUPS order.
test('dayGroup partitions the days with no gap or overlap', () => {
  for (let t = day(2026, 11, 1); t <= day(2027, 3, 31); t++) {
    const today = new Date(t * DAY);
    const monday = t - ((today.getUTCDay() + 6) % 7);
    const first = day(today.getUTCFullYear(), today.getUTCMonth() + 1, 1);
    let prev = -1;
    for (let d = t + 2; d >= t - 70; d--) {
      const group = dayGroup(d, t);
      const idx = DAY_GROUPS.indexOf(group);
      expect(idx).toBeGreaterThanOrEqual(prev);
      prev = idx;
      expect(group === 'today').toBe(d >= t);
      expect(group === 'yesterday').toBe(d === t - 1);
      if (group === 'week') { expect(d).toBeLessThanOrEqual(t - 2); expect(d).toBeGreaterThanOrEqual(monday); }
      if (group === 'month') { expect(d).toBeGreaterThanOrEqual(first); expect(d).toBeLessThan(monday); expect(d).toBeLessThanOrEqual(t - 2); }
      if (group === 'older') { expect(d).toBeLessThan(monday); expect(d).toBeLessThan(first); expect(d).toBeLessThan(t - 1); }
    }
  }
});

// Invariant: the day is the viewer's civil day, not UTC and not a rolling 24 h.
test('localDay follows the zone', () => {
  const a = Date.parse('2026-12-10T23:30:00Z');
  const b = Date.parse('2026-12-11T01:00:00Z');
  expect(localDay('UTC')(b) - localDay('UTC')(a)).toBe(1);
  expect(localDay('Pacific/Auckland')(a)).toBe(localDay('Pacific/Auckland')(b));
  expect(localDay('America/Los_Angeles')(a)).toBe(localDay('America/Los_Angeles')(b));
  expect(localDay('Pacific/Kiritimati')(a)).toBe(day(2026, 12, 11));
  expect(localDay('Pacific/Pago_Pago')(b)).toBe(day(2026, 12, 10));
});

// Invariant: day numbers are exact integers with exactly one per civil date, whatever the length of the day.
test('localDay is exact across DST changes', () => {
  const cases: [string, string, string][] = [
    ['Europe/Amsterdam', '2026-03-28', '2026-03-29'], ['Europe/Amsterdam', '2026-10-24', '2026-10-25'],
    ['America/New_York', '2026-03-07', '2026-03-08'], ['America/New_York', '2026-10-31', '2026-11-01'],
  ];
  for (const [zone, prev, dst] of cases) {
    const f = localDay(zone);
    // Local wall-clock instants found by probing hours either side of the change day; day numbers must step by civil date.
    const base = Date.parse(`${dst}T00:00:00Z`);
    const nums = new Set<number>();
    for (let h = -30; h <= 54; h++) nums.add(f(base + h * 3_600_000));
    const sorted = [...nums].sort((x, y) => x - y);
    expect(sorted.every((n, i) => i === 0 || n - sorted[i - 1] === 1)).toBe(true);
    expect(Number.isInteger(sorted[0])).toBe(true);
    expect(new Date(f(Date.parse(`${dst}T12:00:00Z`)) * DAY).toISOString().slice(0, 10)).toBe(dst);
    expect(new Date(f(Date.parse(`${prev}T12:00:00Z`)) * DAY).toISOString().slice(0, 10)).toBe(prev);
  }
});

// Invariant: groupInbox orders each section by viewer-local day (newest first), keeps the served order within a day, and never mutates its input.
test('groupInbox orders by local day and keeps the served order within a day', () => {
  const A = at('2026-12-10T23:00:00Z', { id: 'A', bucket: 'needs-you', reasons: ['threads'] });
  const B = at('2026-12-11T08:00:00Z', { id: 'B', bucket: 'needs-you', reasons: ['hunks'] });
  const input = [A, B];
  expect(groupInbox(input, NOW, 'UTC')[0].items.map((i) => i.id)).toEqual(['B', 'A']);
  expect(input).toEqual([A, B]);
  const same = [at('2026-12-11T08:00:00Z', { id: 'A', bucket: 'needs-you' }), at('2026-12-11T10:00:00Z', { id: 'B', bucket: 'needs-you' }), at('2026-12-11T10:00:00Z', { id: 'C', bucket: 'needs-you' })];
  expect(groupInbox(same, NOW, 'UTC')[0].items.map((i) => i.id)).toEqual(['A', 'B', 'C']);
  for (const bucket of ['waiting', 'nothing', 'stale'] as const) {
    const rows = [at('2026-12-01T10:00:00Z', { id: 'old', bucket }), at('2026-12-11T10:00:00Z', { id: 'new', bucket })];
    expect(groupInbox(rows, NOW, 'UTC')[0].items.map((i) => i.id)).toEqual(['new', 'old']);
  }
  // One hour apart across local midnight in Amsterdam (UTC+1): different days.
  const edge = [at('2026-12-10T22:30:00Z', { id: 'before' }), at('2026-12-10T23:30:00Z', { id: 'after' })];
  expect(groupInbox(edge, NOW, 'Europe/Amsterdam')[0].items.map((i) => i.id)).toEqual(['after', 'before']);
  expect(groupInbox(edge, NOW, 'UTC')[0].items.map((i) => i.id)).toEqual(['before', 'after']);
});

// Invariant: sections keep the order of first appearance, and there are no empty sections.
test('groupInbox sections keep the order of first appearance', () => {
  const rows = [
    inboxItem({ id: 'a', bucket: 'needs-you' }), inboxItem({ id: 'b', bucket: 'waiting' }), inboxItem({ id: 'c', bucket: 'needs-you' }),
    inboxItem({ id: 'd', bucket: 'stale' }), inboxItem({ id: 'e', bucket: 'nothing' }),
  ];
  expect(groupInbox(rows, NOW, 'UTC').map((s) => [s.bucket, s.items.map((i) => i.id)])).toEqual([['needs-you', ['a', 'c']], ['waiting', ['b']], ['stale', ['d']], ['nothing', ['e']]]);
  expect(groupInbox([], NOW, 'UTC')).toEqual([]);
});

// Invariant: dividers appear only when more than one group is present, never in Stale, and never split or duplicate rows.
test('groupInbox day runs', () => {
  const one = groupInbox([at('2026-12-11T01:00:00Z', { id: 'a' }), at('2026-12-11T02:00:00Z', { id: 'b' })], NOW, 'UTC');
  expect(one[0].days).toBeNull();
  const stale = groupInbox([at('2026-12-11T01:00:00Z', { bucket: 'stale' }), at('2026-01-11T01:00:00Z', { bucket: 'stale' })], NOW, 'UTC');
  expect(stale[0].days).toBeNull();
  const rows = ['2026-01-01', '2026-12-11', '2026-12-10', '2026-12-11', '2026-12-09', '2026-12-08'].map((d, i) => at(`${d}T10:00:00Z`, { id: `r${i}`, bucket: 'needs-you' }));
  const [section] = groupInbox(rows, NOW, 'UTC');
  const days = section.days!;
  expect(days.map((r) => r.group)).toEqual(['today', 'yesterday', 'week', 'older']);
  expect(days.every((r) => r.items.length > 0)).toBe(true);
  expect(days.flatMap((r) => r.items)).toEqual(section.items);
});
