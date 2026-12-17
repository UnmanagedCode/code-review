/** A 1-based line range; `end` null is a single line. */
export type LineRange = { start: number; end: number | null };

/** cc's generic file link (cc's docs/plugin-ui.md → Open links): cc resolves it and asks every `file` handler to open it. */
export const OPEN_FILE_LINK_BASE = 'http://cc.internal/#open/file/';

const SAFE = /[A-Za-z0-9/._-]/;

/**
 * Percent-encodes the UTF-8 bytes of every character of `value` outside `A–Z a–z 0–9 / . _ -`. A raw `+` would decode
 * as a space, `%`, `&` or `=` would corrupt or split the query, and a space or parenthesis would end a markdown link.
 */
export function encodeLinkParam(value: string): string {
  let out = '';
  for (const ch of value) out += SAFE.test(ch) ? ch : encodeURIComponent(ch).replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return out;
}

/** A file named by its checkout: the project, the worktree (null for the main checkout) and the path under that root. */
export type LinkPlace = { project: string; worktree: string | null; path: string };

/** The link that opens `place` at `range`; a null `range` opens the file with no reveal. */
export function ccLink(place: LinkPlace, range: LineRange | null): string {
  const params = [`project=${encodeLinkParam(place.project)}`];
  if (place.worktree) params.push(`worktree=${encodeLinkParam(place.worktree)}`);
  params.push(`path=${encodeLinkParam(place.path)}`);
  if (range) {
    params.push(`line=${range.start}`);
    if (range.end !== null) params.push(`endLine=${range.end}`);
  }
  return `${OPEN_FILE_LINK_BASE}?${params.join('&')}`;
}
