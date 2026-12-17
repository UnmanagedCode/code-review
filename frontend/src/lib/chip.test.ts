import { expect, test } from 'vitest';
import { buildRows } from './diffRows';
import { ignoreWhitespace } from './whitespace';
import { buildChip, CC_CHIP_TITLE_MAX, chipTitle, MAX_CHIP_CODE_CHARS, selectionText, type ChipPlace } from './chip';
import { OPEN_FILE_LINK_BASE } from './ccLink';
import { diffFile, hunk } from '@/test/fixtures';
import type { DiffLine } from './types';

const place = (over: Partial<ChipPlace> = {}): ChipPlace => ({
  reviewId: 'r-1', project: 'app', worktree: 'feature', kind: 'range', headSha: 'abcdef0123456789', baseSha: '1234567fedcba', root: '/work/app/.worktrees/feature', ...over,
});
const file = { path: 'src/a.ts', oldPath: null, status: 'modified' as const };
const lineChip = (over: Partial<Parameters<typeof buildChip>[1]> = {}, p: Partial<ChipPlace> = {}) =>
  buildChip(place(p), { kind: 'lines', file, side: 'new', start: 10, end: 14, text: 'x\ny', ...over } as never, 'typescript');
const link = (data: string) => new URL(/\]\((http[^)]+)\)/.exec(data.split('\n')[0])![1]);

// Invariant: a new-side selection chip names the exact range, links to it by repo-relative path, labels it by absolute path, and carries the code under the right language fence.
test('new-side selection: title, link, label, place, fence and code', () => {
  const { title, data } = lineChip();
  expect(title).toBe('a.ts:10-14');
  const u = link(data);
  const params = new URLSearchParams(u.hash.split('?')[1]);
  expect(u.href.startsWith(OPEN_FILE_LINK_BASE)).toBe(true);
  expect(Object.fromEntries(params)).toEqual({ project: 'app', worktree: 'feature', path: 'src/a.ts', line: '10', endLine: '14' });
  const first = data.split('\n')[0];
  expect(first).toContain('/work/app/.worktrees/feature/src/a.ts:10-14');
  expect(first).toContain('review r-1');
  expect(first).toContain('new side at abcdef0');
  expect(data.split('\n').slice(2)).toEqual(['```typescript', 'x', 'y', '```']);
});

// Invariant: a one-line selection reads and links as a single line, never as a range.
test('one line: title has no range and the link no endLine', () => {
  const { title, data } = lineChip({ start: 10, end: 10 });
  expect(title).toBe('a.ts:10');
  expect(link(data).hash).not.toContain('endLine');
});

// Invariant: without a known checkout path the chip still names the file, by its repo-relative path.
test('with no root the label is the repo-relative path', () => {
  expect(lineChip({}, { root: null }).data.split('\n')[0]).toMatch(/^\[src\/a\.ts:10-14\]\(/);
});

// Invariant: old-side numbers are not the working tree's, so the link carries none; the text says which revision they belong to; a rename is labelled by its old path; a deleted file has nothing to link.
test('old side: no line in the link, base sha named, renamed label, deleted file unlinked', () => {
  const renamed = { path: 'src/new.ts', oldPath: 'src/old.ts', status: 'renamed' as const };
  const { data } = lineChip({ file: renamed, side: 'old' });
  const first = data.split('\n')[0];
  expect(link(data).hash).not.toMatch(/line=/);
  expect(link(data).hash).toContain('path=src/new.ts');
  expect(first).toContain('/src/old.ts:10-14');
  expect(first).toContain('old side at 1234567');
  const gone = lineChip({ file: { path: 'src/a.ts', oldPath: null, status: 'deleted' }, side: 'old' }).data.split('\n')[0];
  expect(gone).not.toContain('](');
});

// Invariant: an uncommitted review has no head commit to cite, so the new side is called the working tree.
test('uncommitted new side says working tree', () => {
  expect(lineChip({}, { kind: 'uncommitted' }).data.split('\n')[0]).toContain('new side (working tree)');
});

// Invariant: a hunk chip carries the hunk id (what get_hunk needs), a diff fence with marked lines, and the new-side range; a pure deletion falls back to the old side.
test('hunk: id, diff fence with prefixes and no-newline marker, new range; pure deletion uses old range', () => {
  const lines: DiffLine[] = [
    { t: 'ctx', old: 1, new: 1, text: 'keep' }, { t: 'del', old: 2, new: null, text: 'gone' }, { t: 'add', old: null, new: 2, text: 'came', noEol: true },
  ];
  const h = hunk({ id: 'h9', header: '@@ -1,2 +1,2 @@', oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines });
  const c = buildChip(place(), { kind: 'hunk', file, hunk: h }, '');
  expect(c.title).toBe('a.ts:1-2');
  expect(c.data.split('\n')[0]).toContain('(h:h9)');
  expect(link(c.data).hash).toContain('line=1&endLine=2');
  expect(c.data.split('\n').slice(2)).toEqual(['```diff', '@@ -1,2 +1,2 @@', ' keep', '-gone', '+came', '\\ No newline at end of file', '```']);
  const del = hunk({ id: 'h8', oldStart: 5, oldLines: 2, newStart: 4, newLines: 0, lines: [{ t: 'del', old: 5, new: null, text: 'a' }, { t: 'del', old: 6, new: null, text: 'b' }] });
  const d = buildChip(place(), { kind: 'hunk', file, hunk: del }, '');
  expect(d.title).toBe('a.ts:5-6');
  expect(d.data.split('\n')[0]).toContain('old side at 1234567');
});

// Invariant: untrusted path/project text cannot break line 1 into several lines or inject markup, and the link round-trips the real path; code containing backticks cannot close its fence.
test('hostile path and code', () => {
  const path = 'we]ird (dir)/a&b#c\nd.ts';
  const c = buildChip(place({ project: 'p]q\n# x' }), { kind: 'lines', file: { ...file, path }, side: 'new', start: 1, end: 1, text: 'a\n```\nb' }, '');
  const lines = c.data.split('\n');
  expect(lines[0]).toMatch(/^\[.*\]\(http:\/\/cc\.internal\/[^ )\n]+\) \(project .*\) — new side at abcdef0$/);
  expect(new URLSearchParams(link(c.data).hash.split('?')[1]).get('path')).toBe(path);
  expect(lines[2]).toBe('````');
  expect(c.title).not.toContain('\n');
});

// Invariant: an oversized selection is cut at a line boundary within the budget and says what was kept; a hunk points to get_hunk for the rest.
test('truncation marks what was kept', () => {
  const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
  const c = lineChip({ start: 1, end: 5000, text });
  const body = c.data.split('\n').slice(3, -2);
  expect(body.join('\n').length).toBeLessThanOrEqual(MAX_CHIP_CODE_CHARS);
  expect(c.data.split('\n').at(-1)).toBe(`[selection truncated: showing lines 1–${body.length} of 1–5000]`);
  const big = hunk({ lines: Array.from({ length: 5000 }, (_, i): DiffLine => ({ t: 'add', old: null, new: i + 1, text: `line ${i}` })), newStart: 1, newLines: 5000 });
  expect(buildChip(place(), { kind: 'hunk', file, hunk: big }, '').data).toMatch(/\[hunk truncated: showing \d+ of 5000 lines; call get_hunk for the rest\]$/);
});

// Invariant: a cut is never silent: even one line longer than the budget (the whole selection, or a hunk's only line) carries a marker saying it was cut.
test('a single overlong line is cut with a marker', () => {
  const long = 'x'.repeat(30_000);
  const c = lineChip({ start: 7, end: 7, text: long });
  expect(c.data.split('\n')[3]).toHaveLength(MAX_CHIP_CODE_CHARS);
  expect(c.data.split('\n').at(-1)).toMatch(/^\[selection truncated: line 7 cut/);
  const multi = lineChip({ start: 1, end: 3, text: `${long}\nb\nc` });
  expect(multi.data.split('\n').at(-1)).toMatch(/^\[selection truncated: line 1 cut/);
  const h = hunk({ newStart: 1, newLines: 1, lines: [{ t: 'add', old: null, new: 1, text: long }] });
  const hc = buildChip(place(), { kind: 'hunk', file, hunk: h }, '');
  expect(hc.data.split('\n').at(-1)).toMatch(/^\[hunk truncated: first line cut.*get_hunk/);
});

// Invariant: cc refuses a title over its limit, so a long file name is shortened with the line suffix kept.
test('title is at most the cc limit for a 300-character name', () => {
  const t = chipTitle(`dir/${'n'.repeat(300)}.ts`, { start: 3, end: 9 });
  expect(t.length).toBeLessThanOrEqual(CC_CHIP_TITLE_MAX);
  expect(t.endsWith('…:3-9')).toBe(true);
});

// Invariant: selection text is exactly the diff's own text for that side, even under Ignore whitespace, and includes gap-expanded context.
test('selectionText: old side under merged whitespace rows, gap context, and a missing line', () => {
  const f = diffFile({ hunks: [hunk({
    oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
    lines: [{ t: 'del', old: 1, new: null, text: '  old' }, { t: 'add', old: null, new: 1, text: 'old' }, { t: 'ctx', old: 2, new: 2, text: 'tail' }],
  })] });
  const merged = buildRows({ hunks: ignoreWhitespace(f.hunks), expansions: {}, texts: {}, total: null });
  expect(merged.some((r) => r.kind === 'line' && r.line.old === 1 && r.line.new === 1)).toBe(true);
  expect(selectionText(f, merged, 'old', 1, 2)).toBe('  old\ntail');
  expect(selectionText(f, merged, 'new', 1, 2)).toBe('old\ntail');
  const rows = buildRows({ hunks: f.hunks, expansions: { 'after:h1': { top: 1, bottom: 0 } }, texts: { 3: 'gap' }, total: 3 });
  expect(selectionText(f, rows, 'new', 2, 3)).toBe('tail\ngap');
  expect(() => selectionText(f, rows, 'new', 3, 5)).toThrow(/Line 4/);
});
