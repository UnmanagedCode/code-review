import { anchorView } from './anchor.js';
import { threadViewWith } from './rollup.js';

/** A thread's positions, oldest first: one per round it was anchored in, ending with its current anchor. */
export const anchorChain = (t) => [...t.pastAnchors, anchorView(t.anchor)];

/**
 * The review's threads as of round `n`, in the stored thread shape.
 * Group threads are left out. Threads opened later are absent and later messages are cut (`laterMessages` counts them). Each thread sits at its
 * anchor of round `n`; one outdated by then sits at its last located anchor. Status is the current one, except that a
 * thread outdated only later shows the status it had when it went outdated.
 * Unread is 0 (`humanReadSeq` Infinity) and no resolution is proposed: a round view is read-only.
 */
export function threadsAt(review, n) {
  const threads = [];
  for (const t of review.threads) {
    if (t.messages[0].round > n || t.anchor.kind === 'group') continue; // a group exists in one round only: past views and comparisons omit it
    const messages = t.messages.filter((m) => m.round <= n);
    const chain = anchorChain(t);
    const last = chain[chain.length - 1];
    const then = {
      ...t, messages, laterMessages: t.messages.length - messages.length,
      humanReadSeq: Infinity, resolveProposed: false,
      closed: null, // closing an outdated thread is a live-review act: no past view shows it
    };
    if (t.status === 'outdated' && n > last.round) {
      threads.push({ ...then, anchor: last });
      continue;
    }
    // Going outdated changes only status (a resolved thread also gains closed), and closing changes only closed, so resolution still tells what it was before.
    then.status = t.status === 'outdated' ? (t.resolution ? 'resolved' : 'open') : t.status;
    threads.push({ ...then, anchor: chain.findLast((a) => a.round <= n) });
  }
  return threads;
}

/** A thread of `threadsAt` as the API shows it (no `state`: a round view is read-only). */
export const roundThreadView = (t) => ({ ...threadViewWith(t, null), laterMessages: t.laterMessages });

/** The review-anchored threads as of round `n`, as the API shows them. */
export const reviewThreadsAt = (review, n) => threadsAt(review, n).filter((t) => t.anchor.kind === 'review').map(roundThreadView);
