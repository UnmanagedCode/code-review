import * as store from './store.js';
import { Refusal } from './refusals.js';
import { carriedClose } from './outdated.js';

// Every wall-clock stamp a stored review carries; ISO strings, so the latest is the string max.
const stamps = (review) => [
  review.createdAt,
  ...review.threads.flatMap((t) => t.messages.map((m) => m.at)),
  ...Object.values(review.verdicts).map((v) => v.at),
  ...review.rounds.map((r) => r.createdAt),
  ...review.submissions.flatMap((s) => [s.composedAt, s.deliveredAt]),
].filter((at) => typeof at === 'string');

const latest = (review) => stamps(review).reduce((a, b) => (b > a ? b : a));

// Agent refreshes left no trace before `agentSeq` existed, so only agent messages count.
const lastAgentSeq = (review) => Math.max(0, ...review.threads.flatMap((t) => t.messages.filter((m) => m.author.kind !== 'human').map((m) => m.seq)));

/** Adds `lastActivityAt` and `agentSeq` where missing; a review that has both is left as it is. */
function backfill(review) {
  if (review.lastActivityAt === undefined) review.lastActivityAt = latest(review);
  if (review.agentSeq === undefined) review.agentSeq = lastAgentSeq(review);
}

/** Gives every anchor (current and past) with no `kind` the `lines` kind. */
function anchorKinds(review) {
  for (const a of review.threads.flatMap((t) => [t.anchor, ...(t.pastAnchors ?? [])])) {
    if (a && a.kind === undefined) a.kind = 'lines';
  }
}

/** Gives a review the group fields it lacks. */
function groupFields(review) {
  review.groups ??= [];
  review.retiredGroups ??= [];
  review.nextGroup ??= 1;
  review.sinceProposal ??= { dropped: 0, newHunkIds: [] };
}

/** Marks every submission with no `kind` as a round submission. */
function submissionKinds(review) {
  for (const s of review.submissions) if (s.kind === undefined) s.kind = 'round';
}

/** Gives a review that predates `author` a null one (no named author). */
const authorField = (review) => { review.author ??= null; };

/** Sets the last-viewed marker of a review that predates it: a review the human has seen counts as seen up to now. */
const lastViewed = (review) => { review.lastViewedSeq ??= review.seenByHuman ? review.seq : 0; };

/** Gives a review the `viewedFiles` map it lacks. */
const viewedFilesField = (review) => { review.viewedFiles ??= {}; };

/** Gives a round stored before hunk ids were kept a null `hunkIds` (the inbox then shows no hunk tally for it). */
const roundHunkIds = (review) => { for (const r of review.rounds) r.hunkIds ??= null; };

/** Gives every thread that predates `closed` one: a resolved thread that went outdated keeps its resolution as its close; any other gets null. */
const closedField = (review) => {
  for (const t of review.threads) if (t.closed === undefined) t.closed = t.status === 'outdated' && t.resolution ? carriedClose(t) : null;
};

/** Gives every round that predates history-rewrite following a null `sync` (it was not made by following one). */
const roundSync = (review) => { for (const r of review.rounds) if (r.sync === undefined) r.sync = null; };

/** Gives a review that predates history-rewrite following a null `followBlocked` (nothing blocked). */
const followBlockedField = (review) => { review.followBlocked ??= null; };

/** Gives a review that predates `requestedBase` its range base as opened: no base moved before rewrites were followed. */
const requestedBaseField = (review) => { if (review.requestedBase === undefined) review.requestedBase = review.kind === 'range' ? review.target.base : null; };

const upgrade = (review) => {
  backfill(review);
  authorField(review);
  anchorKinds(review);
  groupFields(review);
  submissionKinds(review);
  lastViewed(review);
  viewedFilesField(review);
  roundHunkIds(review);
  closedField(review);
  roundSync(review);
  followBlockedField(review);
  requestedBaseField(review);
};

/**
 * Upgrades every stored review to the current shape, once, at startup. Each step self-checks, so a second run writes nothing.
 * A file that cannot be read is logged and left untouched; an unconfigured store is a no-op (the API answers 503 anyway).
 */
export async function migrateStore() {
  let ids;
  try {
    ids = store.ids();
  } catch (e) {
    if (e instanceof Refusal && e.code === 'STORE_UNCONFIGURED') return;
    throw e;
  }
  for (const id of ids) {
    try {
      await store.mutate(id, upgrade);
    } catch (e) {
      store.logSkipped(id, 'not migrated', e);
    }
  }
}
