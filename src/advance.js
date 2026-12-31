import * as git from './git.js';
import { Refusal } from './refusals.js';
import { buildSnapshot } from './snapshot.js';
import { followThreads } from './follow.js';
import { currentRound } from './context.js';
import { hunkIdsOf } from './rollup.js';
import { carryGroups } from './grouping.js';
import { bump } from './activity.js';

// The renames inside each submodule that both rounds' snapshots read, between their heads, as project paths.
async function submoduleRenames(prev, next) {
  const map = {};
  for (const sub of next.subs) {
    const was = prev?.subs.find((s) => s.path === sub.path);
    if (!was || was.headSha === sub.headSha) continue;
    let inside = {};
    try { inside = await git.renames(sub.place, was.headSha, sub.headSha); } catch (e) {
      if (e instanceof Refusal) throw e; // the system could not answer; a plain failure is a commit that is gone
    }
    for (const [to, from] of Object.entries(inside)) map[`${sub.path}/${to}`] = `${sub.path}/${from}`;
  }
  return map;
}

/**
 * Moves a range review to a new round at `shas` ({headSha, baseSha}), in place (the caller holds the review lock):
 * verdicts kept by hunk id or reset, threads re-anchored (`reanchor`: never dropped, outdated when lost), groups carried.
 * `actor` {kind: 'human'|'agent'|'system'}: every new round takes a seq; an agent's is also agent activity. `sync`
 * ({auto, baseRemapped, notFollowed}) marks a round made over a history rewrite and is stored with the counts as the
 * round's `sync`. Any new round clears `followBlocked`. `next`: the new round's snapshot when the caller already built it
 * (to act on its refusal before anything changes). Resolves {round, hunks, threads, groups}.
 */
export async function advanceRange(review, env, co, shas, { actor, sync = null, next: built = null }) {
  const cur = currentRound(review);
  const n = cur.n + 1;
  const next = built ?? (await buildSnapshot({ kind: 'range', repo: co.place, checkout: co.place, ...shas }));
  const nextIds = new Set(hunkIdsOf(next.files));
  let prev = null;
  try { prev = await env.snapshot(); } catch (e) {
    if (!(e instanceof Refusal)) throw e;
  }
  const prevIds = new Set(prev ? hunkIdsOf(prev.files) : []);
  const hunks = { kept: 0, reset: 0, new: [...nextIds].filter((h) => !prevIds.has(h)).length };
  for (const hunkId of Object.keys(review.verdicts)) {
    if (nextIds.has(hunkId)) hunks.kept++;
    else { delete review.verdicts[hunkId]; hunks.reset++; }
  }
  let renames = {};
  try { renames = await git.renames(co.place, cur.headSha, shas.headSha); } catch { /* previous head gone: threads fall back to same-path lookup */ }
  Object.assign(renames, await submoduleRenames(prev, next));
  const threads = await followThreads(review, next, 'reanchor', { renames, round: n });
  const g = carryGroups(review, nextIds, prevIds, n);
  threads.outdated += g.threadsOutdated;
  const groups = { kept: g.kept, dropped: g.dropped };
  const seq = bump(review);
  if (actor.kind === 'agent') review.agentSeq = seq;
  review.rounds.push({
    n, headSha: next.headSha, baseSha: next.baseSha, fingerprint: next.fingerprint, hunkIds: hunkIdsOf(next.files),
    createdAt: new Date().toISOString(), submittedAt: null,
    sync: sync && { auto: sync.auto, baseRemapped: sync.baseRemapped ?? null, notFollowed: sync.notFollowed ?? null, report: { hunks, threads, groups } },
  });
  review.followBlocked = null;
  return { round: n, hunks, threads, groups };
}
