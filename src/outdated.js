/** The close a resolved thread keeps when it goes outdated: its resolution's author and seq, and its disposition. */
export const carriedClose = (t) => ({ by: t.resolution.by, seq: t.resolution.seq, disposition: t.disposition });

/** Marks a live thread outdated. A resolved one stays closed, in `closed`; `status` is the only other field written. */
export function goOutdated(t) {
  if (t.status === 'resolved') t.closed = carriedClose(t);
  t.status = 'outdated';
}
