import * as store from './store.js';
import * as git from './git.js';
import { Refusal, refuse } from './refusals.js';
import { UNREACHABLE } from './exec.js';
import { lookupScope } from './lookups.js';
import { resolveTarget } from './snapshot.js';
import { currentRound, inReview, makeEnv, viewReview } from './context.js';
import { advanceRange } from './advance.js';
import { errorLine } from './text.js';

/** Commits of the rewritten branch searched for a sha base's counterpart (by patch id). */
export const FOLLOW_MAX_COMMITS = 500;

/** A range base that names a commit rather than a ref: it never moves by itself, so a rewrite must remap it. */
export const isShaBase = (base) => /^[0-9a-f]{7,64}$/.test(base);

const SYSTEM = { kind: 'system' };

// Refusals of a follow that a later read may not meet: the stale view is served and nothing is persisted.
const TRANSIENT = [...UNREACHABLE, 'SNAPSHOT_GONE', 'CHECKOUT_GONE', 'DIFF_TOO_LARGE'];
// Refusals of the base's resolution that no retry on the same HEAD can change: recorded as `followBlocked`.
const PERMANENT = ['REF_UNKNOWN', 'NO_COMMON_ANCESTOR'];

const short = (sha) => sha.slice(0, 7);
const blocked = (code, reason) => ({ blocked: { code, reason } });

/**
 * Where a range review's base goes when the history under its current round was rewritten and HEAD is now `newHead`.
 * A ref base re-resolves by itself. A sha base: kept while it is still one of the branch's own commits; at the old fork
 * point, it follows to the new one; an own commit the rewrite replaced moves to its unique counterpart by patch id.
 * `co` is the checkout as cc lists it (`baseBranch` null on a main checkout).
 * Resolves {base, baseRemapped: {from, to}|null} or {blocked: {code, reason}}.
 */
export async function planBase(place, review, co, newHead) {
  const B = review.target.base;
  if (!isShaBase(B)) return { base: B, baseRemapped: null };
  const cur = currentRound(review);
  const rewritten = () => blocked('BASE_COMMIT_REWRITTEN', `base commit ${short(B)} has no unique counterpart after the rewrite: dropped, squashed or changed while resolving a conflict`);
  let full;
  try { full = await git.resolveCommit(place, B); } catch (e) {
    if (e instanceof Refusal && e.code === 'REF_UNKNOWN') return rewritten(); // gone from the store
    throw e;
  }
  let branchSha = null;
  if (co.baseBranch) {
    try { branchSha = await git.resolveCommit(place, co.baseBranch); } catch (e) {
      if (e instanceof Refusal && e.code === 'REF_UNKNOWN') return blocked('BASE_BRANCH_GONE', `the worktree's base branch ${co.baseBranch} no longer exists`);
      throw e;
    }
  }
  const upstream = branchSha !== null && (await git.isAncestor(place, full, branchSha));
  if (!upstream && (await git.isAncestor(place, full, newHead))) return { base: B, baseRemapped: null };
  if (upstream) {
    if (await git.objectsExist(place, [cur.headSha])) return blocked('OLD_HEAD_GONE', `the review's previous head ${short(cur.headSha)} is no longer in the repository, so the old fork point is unknown`);
    if (full !== (await git.mergeBase(place, branchSha, cur.headSha))) {
      return blocked('BASE_BEFORE_FORK', `base ${short(B)} is an upstream commit older than the fork point; keeping it would include the upstream commits the sync brought in`);
    }
    const to = await git.mergeBase(place, branchSha, newHead);
    if (!to) return blocked('NO_COMMON_ANCESTOR', `${co.baseBranch} shares no history with HEAD`);
    return { base: to, baseRemapped: { from: B, to } };
  }
  const newFork = await git.mergeBase(place, branchSha ?? full, newHead);
  if (!newFork) return rewritten();
  const ids = await git.patchIds(place, full, newFork, newHead, FOLLOW_MAX_COMMITS);
  const own = ids.get(full);
  const twins = own ? [...ids].filter(([c, id]) => c !== full && id === own).map(([c]) => c) : [];
  if (twins.length !== 1) return rewritten();
  return { base: twins[0], baseRemapped: { from: B, to: twins[0] } };
}

/** Points the review at its remapped base; a label that named the old base names the new one. The title is left alone. */
export function remapBase(review, { from, to }) {
  review.target.base = to;
  if (review.baseLabel === from) review.baseLabel = to;
}

/**
 * Moves an open range review over a history rewrite seen by a read (`observed`: the round head it saw and the HEAD it
 * saw), under the review lock. Idempotent: a review another request already moved, or already blocked on this HEAD, is
 * left as it is (nothing is written). A base that cannot follow sets `followBlocked` and nothing else.
 * Resolves {moved, blocked}; transient refusals throw and persist nothing.
 */
export const followSync = (id, { fromHead, toHead }, scope) => inReview(id, async (review, env) => {
  const idle = { moved: false, blocked: false };
  if (review.status !== 'open' || review.kind !== 'range' || currentRound(review).headSha !== fromHead || review.followBlocked?.headSha === toHead) return idle;
  const block = ({ code, reason }) => {
    review.followBlocked = { code, reason, headSha: toHead };
    return { moved: false, blocked: true };
  };
  const co = await env.checkout();
  const plan = await planBase(co.place, review, co, toHead);
  if (plan.blocked) return block(plan.blocked);
  let shas;
  try { shas = await resolveTarget(co.place, 'range', { base: plan.base }); } catch (e) {
    if (e instanceof Refusal && PERMANENT.includes(e.code)) return block({ code: e.code, reason: e.message });
    throw e;
  }
  if (shas.headSha !== toHead) return idle; // HEAD moved again since the read saw it: the next read follows
  await advanceRange(review, env, co, shas, { actor: SYSTEM, sync: { auto: true, baseRemapped: plan.baseRemapped } });
  if (plan.baseRemapped) remapBase(review, plan.baseRemapped);
  return { moved: true, blocked: false };
}, scope);

// A blocked follow whose HEAD is back on the round's line (no longer rewritten under it) no longer applies.
const clearBlocked = (id, headSha) => store.mutate(id, (review) => {
  if (review.followBlocked?.headSha === headSha) review.followBlocked = null;
  return { ok: true };
});

/**
 * Read path of an open range review that follows a history rewrite (a sync or rebase of its branch): when the current
 * round's head is no longer an ancestor of HEAD, the review moves to a new round (`followSync`) before `fn(review, env)`
 * reads it. The check rides on the summary's PROBE (`rewritten`), so a read with no rewrite costs nothing more. Other
 * reviews read as `viewReview`. A transient failure to follow is logged and the stale view served.
 */
export async function followedView(id, fn, scope = lookupScope()) {
  const review = store.read(id);
  if (!review) return refuse('REVIEW_UNKNOWN', `unknown review: ${id}`);
  if (review.kind !== 'range' || review.status !== 'open') return viewReview(id, fn, scope);
  const env = makeEnv(review, scope);
  let p;
  try { p = await env.probe({ status: true }); } catch (e) {
    if (e instanceof Refusal && UNREACHABLE.includes(e.code)) return fn(review, env); // the summary degrades it
    throw e;
  }
  const head = p.where === 'checkout' ? p.status?.head : null;
  const cur = currentRound(review);
  if (head && head !== cur.headSha && p.rewritten === true && review.followBlocked?.headSha !== head) {
    try {
      await followSync(id, { fromHead: cur.headSha, toHead: head }, scope);
      return viewReview(id, fn, scope);
    } catch (e) {
      if (!(e instanceof Refusal) || !TRANSIENT.includes(e.code)) throw e;
      console.warn(`code-review: review ${id} could not follow a history rewrite yet: ${errorLine(e)}`);
    }
  } else if (review.followBlocked && p.rewritten === false) {
    await clearBlocked(id, review.followBlocked.headSha);
    return viewReview(id, fn, scope);
  }
  return fn(review, env);
}
