import { expect, test } from 'vitest';
import { diffFile, hunk, lines } from '@/test/fixtures';
import { OPEN_FILE_LINK_BASE } from './ccLink';
import { editorLink, hunkSpan, NEAR_TITLE } from './editorLink';
import type { FileHunk, TextHunk } from './types';

const PLACE = { project: 'app', worktree: 'feature' };
const fileHunk: FileHunk = { id: 'f1', kind: 'file', lines: [], verdict: null };
const linkFor = (h: TextHunk | FileHunk, exact = true, over: Parameters<typeof diffFile>[0] = {}) =>
  editorLink(PLACE, diffFile({ hunks: [h], ...over }), h, exact);
const query = (href: string) => Object.fromEntries(new URLSearchParams(href.slice(`${OPEN_FILE_LINK_BASE}?`.length)));

// Invariant: the lines are the added ones, never the surrounding context a hunk starts and ends with.
test('a hunk with additions spans its first to last added line', () => {
  const h = hunk({ lines: lines('c1 d2 a2 c3 a4 c5') });
  expect(hunkSpan(h)).toEqual({ start: 2, end: 4 });
  expect(query(linkFor(h)!.href)).toEqual({ project: 'app', worktree: 'feature', path: 'src/a.ts', line: '2', endLine: '4' });
  expect(linkFor(h)).toMatchObject({ text: 'Open L2–4', label: 'Open L2–4 of src/a.ts in editor' });
});

// Invariant: one added line is sent and named as one line.
test('a single line has no endLine', () => {
  const link = linkFor(hunk({ lines: lines('c1 c2 d3 a3 c4') }))!;
  expect(query(link.href)).not.toHaveProperty('endLine');
  expect(link.text).toBe('Open L3');
});

// Invariant: a deletion-only hunk points at the context around the removal, or at the one line a file's edge leaves.
test('a deletion-only hunk spans the context lines around the removal', () => {
  expect(hunkSpan(hunk({ lines: lines('c1 c2 c3 d4 d5 c6 c7') }))).toEqual({ start: 3, end: 4 });
  expect(hunkSpan(hunk({ lines: lines('d1 c2 c3') }))).toEqual({ start: 1, end: 1 });
  expect(hunkSpan(hunk({ lines: lines('c1 c2 d3') }))).toEqual({ start: 2, end: 2 });
});

// Invariant: with no new-side line the link still opens the file, and sends no line.
test('an emptied file and a file-level hunk open the file without a line', () => {
  for (const h of [hunk({ lines: lines('d1 d2') }), fileHunk]) {
    for (const exact of [true, false]) {
      const link = linkFor(h, exact)!;
      expect(link).toMatchObject({ text: 'Open in editor', label: 'Open src/a.ts in editor' });
      expect(link.title).toBeUndefined();
      expect(query(link.href)).not.toHaveProperty('line');
      expect(query(link.href)).not.toHaveProperty('endLine');
    }
  }
});

// Invariant: a range that may have shifted is never presented or highlighted as exact.
test('near sends only the start line and says so', () => {
  const link = linkFor(hunk({ lines: lines('c1 a2 a3 a4') }), false)!;
  expect(query(link.href)).toMatchObject({ line: '2' });
  expect(query(link.href)).not.toHaveProperty('endLine');
  expect(link).toMatchObject({ text: 'Open near L2', label: 'Open near L2 of src/a.ts in editor', title: NEAR_TITLE });
});

// Invariant: only a path that exists in the new side is linked.
test('a deleted file has no link and a renamed file links its new path', () => {
  expect(linkFor(hunk(), true, { status: 'deleted' })).toBeNull();
  expect(query(linkFor(fileHunk, true, { status: 'renamed', oldPath: 'old.ts', path: 'new.ts' })!.href).path).toBe('new.ts');
});

// Invariant: an untrusted path cannot split or corrupt the query or end a markdown link.
test('a path with query and markdown characters survives the href', () => {
  const path = 'a & b/#c+d (e).ts';
  const link = linkFor(hunk(), true, { path })!;
  expect(query(link.href).path).toBe(path);
  expect(link.href).not.toMatch(/[ )]/);
});

// Invariant: Ignore whitespace and Context lines change what is shown, never where the link points.
test('a display copy of a hunk links the raw hunk\'s lines', () => {
  const raw = hunk({ lines: lines('c1 d2 a2 a3 c4') });
  const copy = hunk({ lines: lines('c3') });
  expect(query(editorLink(PLACE, diffFile({ hunks: [raw] }), copy, true)!.href)).toMatchObject({ line: '2', endLine: '3' });
});

// Invariant: no hunk is too large to link: tracked files have no line cap, and a throw here unmounts the page.
test('a hunk with 300k added lines still spans them', () => {
  const big = hunk({ lines: Array.from({ length: 300_000 }, (_, i) => ({ t: 'add' as const, old: null, new: i + 1, text: 'x' })) });
  expect(hunkSpan(big)).toEqual({ start: 1, end: 300_000 });
});

// Invariant: a hunk the file does not list opens the file rather than crashing.
test('a hunk missing from the file links the file without a line', () => {
  const link = editorLink(PLACE, diffFile({ hunks: [hunk()] }), hunk({ id: 'zz' }), true)!;
  expect(link.text).toBe('Open in editor');
  expect(query(link.href)).not.toHaveProperty('line');
});
