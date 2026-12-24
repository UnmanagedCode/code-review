import { ccLink, type LineRange } from './ccLink';
import type { DiffFile, Hunk } from './types';

export const NEAR_TITLE = 'The checkout differs from the code shown, so these lines may have moved.';

/**
 * The new-side lines a hunk's editor link opens (the editor shows the checkout, which has no old lines): its added lines'
 * first to last; for a deletion-only hunk the context line before the first removal through the one after the last (just
 * one at a file's start or end). Null when the hunk has no new-side line: not text, or the file is emptied.
 */
export function hunkSpan(hunk: Hunk): { start: number; end: number } | null {
  if (hunk.kind !== 'text') return null;
  // Added lines come in new-side order, so the ends are the range. No spreading: a hunk's size is uncapped.
  const added = hunk.lines.filter((l) => l.t === 'add');
  if (added.length) return { start: added[0].new!, end: added[added.length - 1].new! };
  const first = hunk.lines.findIndex((l) => l.t === 'del');
  if (first < 0) return null;
  const last = hunk.lines.findLastIndex((l) => l.t === 'del');
  const before = hunk.lines.slice(0, first).findLast((l) => l.new !== null)?.new ?? null;
  const after = hunk.lines.slice(last + 1).find((l) => l.new !== null)?.new ?? null;
  if (before === null && after === null) return null;
  return { start: (before ?? after)!, end: (after ?? before)! };
}

export interface EditorLinkData { href: string; text: string; label: string; title?: string }

/**
 * The editor link of one hunk of `file`, or null for a deleted file. The lines are the raw hunk's (`file.hunks`, looked up
 * by id: `hunk` may be a display copy; a miss opens the file with no line). `exact`: the checkout holds the code shown, so the range is sent as is; otherwise
 * only the start line is, and the text says "near".
 */
export function editorLink(
  place: { project: string; worktree: string | null }, file: Pick<DiffFile, 'path' | 'status' | 'hunks'>, hunk: Hunk, exact: boolean,
): EditorLinkData | null {
  if (file.status === 'deleted') return null;
  const raw = file.hunks.find((h) => h.id === hunk.id);
  const span = raw ? hunkSpan(raw) : null;
  const range: LineRange | null = span && { start: span.start, end: exact && span.end > span.start ? span.end : null };
  const href = ccLink({ project: place.project, worktree: place.worktree, path: file.path }, range);
  if (!range) return { href, text: 'Open in editor', label: `Open ${file.path} in editor` };
  const text = exact ? `Open L${range.start}${range.end !== null ? `–${range.end}` : ''}` : `Open near L${range.start}`;
  return { href, text, label: `${text} of ${file.path} in editor`, ...(!exact && { title: NEAR_TITLE }) };
}
