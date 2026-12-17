import { ccLink, type LineRange } from './ccLink';
import type { Row } from './diffRows';
import type { DiffFile, Kind, Side, TextHunk } from './types';

/** cc's `CHIP_TITLE_MAX` (`src/contextChip.ts` in code-conductor) owns this value; a longer title is refused. */
export const CC_CHIP_TITLE_MAX = 200;
/** The most code a chip carries; more is cut at a line boundary and says so. */
export const MAX_CHIP_CODE_CHARS = 20_000;

export type ChipFile = Pick<DiffFile, 'path' | 'oldPath' | 'status'>;
export type ChipPlace = {
  reviewId: string; project: string; worktree: string | null; kind: Kind;
  headSha: string; baseSha: string;
  /** The checkout's absolute path, or null when unknown. */
  root: string | null;
};
export type ChipSource =
  | { kind: 'lines'; file: ChipFile; side: Side; start: number; end: number; text: string }
  | { kind: 'hunk'; file: ChipFile; hunk: TextHunk };

/** The absolute path of `path` under the root at `rootPath`. */
export const absPath = (rootPath: string, path: string) => `${rootPath.endsWith('/') ? rootPath.slice(0, -1) : rootPath}/${path}`;

const pct = (c: string) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;

/** Control characters percent-encoded, so text cannot start a new line or block. */
export const encodeControls = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, pct);

/**
 * Untrusted text (a path, a project or worktree name, a hunk header) made inert inside one markdown line: ASCII punctuation
 * other than `/ . - :` is backslash-escaped (so `[`, `]`, `*`, `_` cannot open a link or emphasis), and control characters
 * are percent-encoded so it cannot start a new line or block.
 */
export function escapeInline(text: string): string {
  return encodeControls(text.replace(/[!-,;-@[-`{-~]/g, (c) => `\\${c}`));
}

/** A backtick fence longer than any backtick run in `text`, at least three. */
export function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * `text` cut to `max` characters at a line boundary (a single overlong first line is cut inside it, `cutLine`); `kept` and
 * `total` count lines. `cut` is true whenever anything was dropped, including the tail of one line.
 */
export function truncateLines(text: string, max: number): { text: string; kept: number; total: number; cut: boolean; cutLine: boolean } {
  const lines = text.split('\n');
  if (text.length <= max) return { text, kept: lines.length, total: lines.length, cut: false, cutLine: false };
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    const add = (kept.length ? 1 : 0) + line.length;
    if (length + add > max) break;
    kept.push(line);
    length += add;
  }
  const cutLine = kept.length === 0;
  if (cutLine) kept.push(lines[0].slice(0, max));
  return { text: kept.join('\n'), kept: kept.length, total: lines.length, cut: true, cutLine };
}

/**
 * The chip title: the file's name, then `:start[-end]`. One line that cc's trim cannot empty, at most CC_CHIP_TITLE_MAX
 * characters: a longer name is cut (whole code points) and ends in `…`, the line suffix kept.
 */
export function chipTitle(path: string, range: LineRange | null): string {
  let name = encodeControls(path.slice(path.lastIndexOf('/') + 1));
  if (name.trim() === '') name = name.replace(/\s/g, (c) => encodeURIComponent(c).toUpperCase());
  const suffix = range ? `:${range.start}${range.end !== null ? `-${range.end}` : ''}` : '';
  if (name.length + suffix.length <= CC_CHIP_TITLE_MAX) return name + suffix;
  const budget = CC_CHIP_TITLE_MAX - suffix.length - 1;
  let cut = '';
  for (const ch of name) {
    if (cut.length + ch.length > budget) break;
    cut += ch;
  }
  return `${cut}…${suffix}`;
}

const range = (start: number, end: number): LineRange => ({ start, end: end === start ? null : end });

/** Exact text of lines start..end on `side`. Raw `file.hunks[].lines` win; `rows` add gap-expanded context. Throws if a line is missing. */
export function selectionText(file: DiffFile, rows: Row[], side: Side, start: number, end: number): string {
  const byLine = new Map<number, string>();
  const num = (l: { old: number | null; new: number | null }) => (side === 'old' ? l.old : l.new);
  for (const r of rows) if (r.kind === 'line') { const n = num(r.line); if (n !== null) byLine.set(n, r.line.text); }
  for (const h of file.hunks) for (const l of h.lines) { const n = num(l); if (n !== null) byLine.set(n, l.text); }
  const out: string[] = [];
  for (let n = start; n <= end; n++) {
    const t = byLine.get(n);
    if (t === undefined) throw new Error(`Line ${n} (${side} side) isn't loaded, so it can't be added to the prompt`);
    out.push(t);
  }
  return out.join('\n');
}

/** What a chip shows and links for a hunk: the new side's lines, or the old side's for a pure deletion. */
function hunkRange(h: TextHunk): { side: Side; range: LineRange } {
  if (h.newLines === 0) return { side: 'old', range: range(h.oldStart, h.oldStart + Math.max(h.oldLines, 1) - 1) };
  return { side: 'new', range: range(h.newStart, h.newStart + h.newLines - 1) };
}

const hunkCode = (h: TextHunk) => h.lines.flatMap((l) => [
  `${l.t === 'add' ? '+' : l.t === 'del' ? '-' : ' '}${l.text}`,
  ...(l.noEol ? ['\\ No newline at end of file'] : []),
]).join('\n');

/** The context chip for a selection or a hunk: a linked, placed reference to the code, then the code fenced. */
export function buildChip(place: ChipPlace, src: ChipSource, lang: string): { title: string; data: string } {
  const { file } = src;
  const { side, range: r } = src.kind === 'lines' ? { side: src.side, range: range(src.start, src.end) } : hunkRange(src.hunk);
  const path = side === 'new' ? file.path : file.oldPath ?? file.path;
  const shown = place.root === null ? path : absPath(place.root, path);
  const label = escapeInline(`${shown}:${r.start}${r.end !== null ? `-${r.end}` : ''}`);
  const target = { project: place.project, worktree: place.worktree, path: file.path };
  const link = side === 'new' ? ccLink(target, r) : file.status === 'deleted' ? null : ccLink(target, null);
  const ref = link ? `[${label}](${link})` : label;
  const where = side === 'new'
    ? place.kind === 'uncommitted' ? 'new side (working tree)' : `new side at ${place.headSha.slice(0, 7)}`
    : `old side at ${place.baseSha.slice(0, 7)}; line numbers are that revision's`;
  const worktree = place.worktree ? `, worktree ${escapeInline(place.worktree)}` : '';
  const what = src.kind === 'hunk' ? `hunk ${escapeInline(src.hunk.header)} (h:${src.hunk.id}), ${where}` : where;
  const head = `${ref} (project ${escapeInline(place.project)}${worktree}, review ${escapeInline(place.reviewId)}) — ${what}`;

  let info: string;
  let code: string;
  let marker: string | null = null;
  if (src.kind === 'lines') {
    info = lang;
    const t = truncateLines(src.text, MAX_CHIP_CODE_CHARS);
    code = t.text;
    if (t.cut) marker = t.cutLine ? `[selection truncated: line ${src.start} cut to its first ${MAX_CHIP_CODE_CHARS} characters; lines ${src.start}–${src.end} selected]` : `[selection truncated: showing lines ${src.start}–${src.start + t.kept - 1} of ${src.start}–${src.end}]`;
  } else {
    info = 'diff';
    const t = truncateLines(hunkCode(src.hunk), MAX_CHIP_CODE_CHARS);
    code = `${src.hunk.header}${t.text ? `\n${t.text}` : ''}`;
    if (t.cut) marker = t.cutLine ? `[hunk truncated: first line cut to its first ${MAX_CHIP_CODE_CHARS} characters; ${t.total} lines in all; call get_hunk for the rest]` : `[hunk truncated: showing ${t.kept} of ${t.total} lines; call get_hunk for the rest]`;
  }
  const fence = fenceFor(code);
  return {
    title: chipTitle(path, r),
    data: [head, '', `${fence}${info}`, code, fence, ...(marker ? [marker] : [])].join('\n'),
  };
}
