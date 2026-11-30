// A range review follows a history rewrite of its branch (a sync's rebase, any rebase): detected on a read, moved to a
// new round once, its base remapped when it names a commit, and flagged (never silently) when it cannot follow.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, HUMAN, agent, editLines } from './_world.js';
import * as reviews from '../src/reviews.js';
import * as threads from '../src/threads.js';
import * as store from '../src/store.js';
import * as git from '../src/git.js';

let w;
afterEach(() => { w?.cleanup(); w = null; });

const ok = (res) => { assert.equal(res.ok, true, JSON.stringify(res).slice(0, 300)); return res; };
const at = (file, line) => ({ kind: 'lines', file, side: 'new', startLine: line });
const paths = (res) => res.files.map((f) => f.path).sort();
const rounds = (id) => store.read(id).rounds;
/** Exec calls `fn` causes. */
async function execsOf(fn) {
  const from = w.cc.state.execCalls.length;
  const value = await fn();
  return { value, execs: w.cc.state.execCalls.slice(from) };
}
const isProbe = (b) => b.argv[0] === 'sh' && b.argv[2].includes('w=checkout');

/** A worktree `feature` with commits c1 (a.js line 2), c2 (n.js), c3 (b.js line 3) on top of main. */
async function branch() {
  w = await world();
  const wt = w.addWorktree();
  const c1 = wt.commit({ 'a.js': editLines({ 2: 'two' }) }, 'c1');
  const c2 = wt.commit({ 'n.js': 'n1\nn2\n' }, 'c2');
  const c3 = wt.commit({ 'b.js': editLines({ 3: 'b-three' }, 10) }, 'c3');
  return { wt, c1, c2, c3, fork: w.repo.git('rev-parse', 'main') };
}

/** main gains an unrelated file, then the worktree is rebased onto it (what cc's sync does when the branch has own commits). */
function sync(wt) {
  w.repo.commit({ 'up.txt': 'upstream\n' }, 'upstream');
  wt.git('rebase', '-q', 'main');
  return { head: wt.git('rev-parse', 'HEAD'), main: w.repo.git('rev-parse', 'main') };
}

/** The worktree's commit whose subject is `subject`. */
const bySubject = (wt, subject) => wt.git('log', '--format=%H', '--grep', `^${subject}$`, '-n', '1', 'HEAD');

test('a branch-base range review follows a rebase on the next get_review', async () => {
  // Invariant: after a rebase, the first read moves the review to a new round at the new HEAD and the new fork point
  // (only the branch's own commits), with verdicts kept by hunk id, threads re-anchored to the new round, headMoved false and synced.auto set.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  assert.equal(review.target.base, 'main');
  const hunk = ok(await reviews.diff(review.id, { file: 'a.js' })).files[0].hunks[0].id;
  ok(await reviews.setVerdict(review.id, hunk, 'accepted'));
  const tid = ok(await threads.annotate(review.id, HUMAN, { anchor: at('n.js', 1), kind: 'comment', body: 'x' })).thread.id;
  const { head, main } = sync(wt);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.headSha, got.review.baseSha, got.review.headMoved], [2, head, main, false]);
  assert.deepEqual(paths(got), ['a.js', 'b.js', 'n.js'], 'the upstream file is not in the range');
  assert.equal(got.review.synced.auto, true);
  assert.equal(got.review.synced.round, 2);
  assert.deepEqual(got.review.synced.hunks, { kept: 1, reset: 0, new: 0 });
  assert.equal(got.review.followBlocked, null);
  assert.equal(got.review.counts.hunks.accepted, 1);
  const t = store.read(review.id).threads.find((x) => x.id === tid);
  assert.deepEqual([t.status, t.anchor.round, t.anchor.startLine], ['open', 2, 1]);
  assert.equal(got.rounds[1].sync.auto, true);
});

test('new commits on top do not auto-follow', async () => {
  // Invariant: a HEAD that still descends from the round's head is only "HEAD moved": no round, no sync, nothing written.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  const rev = store.read(review.id).rev;
  wt.commit({ 'c.js': 'c\n' });
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.headMoved, got.review.synced, got.review.followBlocked], [1, true, null, null]);
  ok(await threads.listThreads(review.id, {}));
  ok(await reviews.listReviews({ project: 'app' }));
  assert.equal(store.read(review.id).rev, rev);
});

test('concurrent reads after a rebase create exactly one round', async () => {
  // Invariant: the follow is idempotent under the review lock: however many reads see the rewrite at once, one round and one sync record result.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  sync(wt);
  const all = await Promise.all([
    reviews.getReview(review.id), reviews.getReview(review.id), reviews.getReview(review.id),
    reviews.listReviews({ project: 'app' }), threads.listThreads(review.id, { status: 'all' }),
  ]);
  all.forEach(ok);
  assert.equal(rounds(review.id).length, 2);
  assert.equal(rounds(review.id).filter((r) => r.sync).length, 1);
  assert.ok(all.slice(0, 3).every((r) => r.review.round === 2), 'every read answers with the followed round');
});

test('a sha base at the fork point follows to the new fork point', async () => {
  // Invariant: a commit base equal to the old fork point is remapped to the new one, so the range keeps only the branch's own commits.
  const { wt, fork } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: fork }, HUMAN));
  const { main } = sync(wt);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual(got.review.target, { base: main });
  assert.deepEqual(got.review.synced.baseRemapped, { from: fork, to: main });
  assert.deepEqual(paths(got), ['a.js', 'b.js', 'n.js']);
  assert.equal(store.read(review.id).baseLabel, main, 'a label that named the old base names the new one');
});

test('a sha base on an own commit is remapped by patch-id', async () => {
  // Invariant: a commit base inside the branch is remapped to its rebased counterpart (same patch id), so the range is still the commits after it.
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  assert.deepEqual(paths(ok(await reviews.getReview(review.id))), ['b.js', 'n.js']);
  sync(wt);
  const c1x = bySubject(wt, 'c1');
  assert.notEqual(c1x, c1);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.target.base, got.review.baseSha], [2, c1x, c1x]);
  assert.deepEqual(got.review.synced.baseRemapped, { from: c1, to: c1x });
  assert.deepEqual(paths(got), ['b.js', 'n.js']);
});

/** Rewrites the branch with c1 changed (`edits` to a.js instead of line 2 'two'), then c2 and c3 again: no commit keeps c1's patch. */
function rewriteC1(wt, edits = { 2: 'TWO' }) {
  wt.git('reset', '-q', '--hard', 'main');
  wt.commit({ 'a.js': editLines(edits) }, 'c1');
  wt.commit({ 'n.js': 'n1\nn2\n' }, 'c2');
  wt.commit({ 'b.js': editLines({ 3: 'b-three' }, 10) }, 'c3');
  return wt.git('rev-parse', 'HEAD');
}

test('an own-commit base changed by the rewrite blocks, visibly and once', async () => {
  // Invariant: a commit base with no unique counterpart leaves the round in place and records followBlocked (code, reason, the HEAD it saw);
  // a later read on the same HEAD does not retry: it costs the one PROBE a read always costs.
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  const head = rewriteC1(wt);
  const got = ok(await reviews.getReview(review.id));
  assert.equal(got.review.round, 1);
  assert.equal(got.review.headMoved, true);
  assert.equal(got.review.followBlocked.code, 'BASE_COMMIT_REWRITTEN');
  assert.equal(got.review.followBlocked.headSha, head);
  assert.match(got.review.followBlocked.reason, new RegExp(c1.slice(0, 7)));
  const rev = store.read(review.id).rev;
  const again = await execsOf(() => reviews.getReview(review.id));
  ok(again.value);
  assert.equal(again.execs.length, 1);
  assert.ok(isProbe(again.execs[0]));
  assert.equal(store.read(review.id).rev, rev);
});

for (const which of ['older', 'newer']) {
  test(`an upstream commit base ${which} than the old fork point blocks BASE_NOT_FORK_POINT`, async () => {
    // Invariant: a commit base on the base branch that is not the old fork point (older, or newer: main advanced past the fork) is never moved (where it should go is unknown): flagged, no round, and the reason says what the base is.
    w = await world();
    const root = w.repo.git('rev-parse', 'HEAD');
    if (which === 'older') w.repo.commit({ 'm.txt': 'm1\n' }, 'm1');
    const wt = w.addWorktree();
    wt.commit({ 'a.js': editLines({ 2: 'two' }) }, 'c1');
    const base = which === 'older' ? root : w.repo.commit({ 'm.txt': 'm1\n' }, 'm1');
    const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base }, HUMAN));
    sync(wt);
    const got = ok(await reviews.getReview(review.id));
    assert.deepEqual([got.review.round, got.review.followBlocked.code], [1, 'BASE_NOT_FORK_POINT']);
    assert.match(got.review.followBlocked.reason, new RegExp(`^base ${base.slice(0, 7)} is a commit of main other than the review's old fork point`));
    assert.equal(rounds(review.id).length, 1);
  });
}

test('a deleted branch base blocks REF_UNKNOWN', async () => {
  // Invariant: a ref base that no longer resolves when a rewrite is followed is a permanent refusal: recorded as followBlocked, and the read still answers.
  const { wt } = await branch();
  w.repo.git('branch', 'side', 'main');
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: 'side' }, HUMAN));
  w.repo.git('branch', '-D', 'side');
  sync(wt);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.followBlocked.code], [1, 'REF_UNKNOWN']);
});

test('refresh after a blocked follow keeps the base and reports notFollowed', async () => {
  // Invariant: a refresh over a rewrite whose base cannot follow proceeds with the fixed base, says so (synced, notFollowed) and records it on the round; the new round clears followBlocked.
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  rewriteC1(wt);
  assert.equal(ok(await reviews.getReview(review.id)).review.followBlocked.code, 'BASE_COMMIT_REWRITTEN');
  const res = ok(await reviews.refreshReview(review.id, agent('s-a')));
  assert.equal(res.synced, true);
  assert.equal(res.notFollowed.code, 'BASE_COMMIT_REWRITTEN');
  assert.equal(res.baseRemapped, undefined);
  const stored = store.read(review.id);
  assert.equal(stored.followBlocked, null);
  assert.equal(stored.target.base, c1);
  assert.deepEqual([stored.rounds.at(-1).sync.auto, stored.rounds.at(-1).sync.notFollowed.code], [false, 'BASE_COMMIT_REWRITTEN']);
  const got = ok(await reviews.getReview(review.id));
  assert.equal(got.review.synced.notFollowed.code, 'BASE_COMMIT_REWRITTEN');
});

test('manual refresh over a rewrite remaps like the auto-follow', async () => {
  // Invariant: refresh_review run before any read follows the same plan: the commit base is remapped and the round records sync.auto false.
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  sync(wt);
  const c1x = bySubject(wt, 'c1');
  const res = ok(await reviews.refreshReview(review.id, HUMAN));
  assert.deepEqual([res.round, res.synced, res.baseRemapped], [2, true, { from: c1, to: c1x }]);
  const last = rounds(review.id).at(-1);
  assert.deepEqual([last.sync.auto, last.sync.baseRemapped, last.baseSha], [false, { from: c1, to: c1x }, c1x]);
  assert.equal(store.read(review.id).target.base, c1x);
});

test('a plain refresh with no rewrite reports synced false and records no sync', async () => {
  // Invariant: synced is only for rounds made over a rewrite; a refresh over new commits on top stores sync null.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  wt.commit({ 'c.js': 'c\n' });
  const res = ok(await reviews.refreshReview(review.id, HUMAN));
  assert.deepEqual([res.round, res.synced, 'baseRemapped' in res, 'notFollowed' in res], [2, false, false, false]);
  assert.equal(rounds(review.id).at(-1).sync, null);
});

test('a thread on lines the rewrite changed goes outdated, never dropped', async () => {
  // Invariant: a follow re-anchors like a refresh (reanchor mode): a thread whose lines a conflict resolution changed is outdated and still listed; its hunk's verdict resets.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  const hunk = ok(await reviews.diff(review.id, { file: 'a.js' })).files[0].hunks[0].id;
  ok(await reviews.setVerdict(review.id, hunk, 'accepted'));
  const tid = ok(await threads.annotate(review.id, HUMAN, { anchor: at('a.js', 2), kind: 'comment', body: 'about two' })).thread.id;
  rewriteC1(wt, { 1: 'ONE', 2: 'TWO', 3: 'THREE', 4: 'FOUR', 5: 'FIVE' }); // the line and its context changed: not even drifted
  const out = ok(await threads.listThreads(review.id, { status: 'outdated' }));
  assert.deepEqual(out.threads.map((t) => t.id), [tid]);
  assert.equal(out.counts.outdated, 1);
  const stored = store.read(review.id);
  assert.deepEqual(stored.droppedThreads, []);
  assert.equal(stored.rounds.length, 2);
  assert.deepEqual([stored.rounds[1].sync.report.threads.outdated, stored.rounds[1].sync.report.hunks.reset], [1, 1]);
});

test('closed and commit reviews never follow', async () => {
  // Invariant: only open range reviews follow: a closed range review and a commit review are left byte-identical by reads after a rebase.
  const { wt } = await branch();
  const { review: range } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  ok(await reviews.patchReview(range.id, { status: 'closed' }));
  const { review: commit } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', kind: 'commit' }, HUMAN));
  const before = [store.read(range.id), store.read(commit.id)].map((r) => JSON.stringify(r));
  sync(wt);
  for (const id of [range.id, commit.id]) {
    ok(await reviews.getReview(id));
    ok(await threads.listThreads(id, { status: 'all' }));
  }
  ok(await reviews.listReviews({ project: 'app', status: 'all' }));
  assert.deepEqual([store.read(range.id), store.read(commit.id)].map((r) => JSON.stringify(r)), before);
});

test('a transient failure while following serves the stale view', async (t) => {
  // Invariant: a system that stops answering mid-follow fails nothing: the read answers the old round (headMoved true), nothing is persisted, one warning is logged; the next read follows.
  const warn = t.mock.method(console, 'warn', () => {});
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  sync(wt);
  const rev = store.read(review.id).rev;
  const down = { status: 502, body: { error: 'link down', code: 'SYSTEM_UNREACHABLE' } };
  w.cc.state.execHook = (b) => (b.argv.includes('merge-base') && !b.argv.includes('--is-ancestor') ? down : null);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.headMoved, got.review.snapshotError], [1, true, undefined]);
  assert.equal(store.read(review.id).rev, rev);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /could not follow a history rewrite yet: .*SYSTEM_UNREACHABLE|link down/);
  w.cc.state.execHook = null;
  assert.equal(ok(await reviews.getReview(review.id)).review.round, 2);
});

test('a blocked follow is cleared once HEAD is back on the round\'s line', async () => {
  // Invariant: followBlocked describes the current HEAD only: when HEAD again descends from the round's head, the flag is cleared (and a refresh that finds nothing new could not clear it).
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  const old = wt.git('rev-parse', 'HEAD');
  rewriteC1(wt);
  assert.ok(ok(await reviews.getReview(review.id)).review.followBlocked);
  wt.git('reset', '-q', '--hard', old);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.followBlocked, got.review.round, got.review.headMoved], [null, 1, false]);
});

test('probe reports rewritten true/false/null', async () => {
  // Invariant: PROBE's ancestry field: false while the commit is HEAD or an ancestor of it, true once it is not (or it is missing from the store), null when not asked or answered from the main checkout.
  const { wt, c2, c3 } = await branch();
  const place = { system: 'local', remoteId: null, path: wt.dir };
  const ask = (ancestorOf, path = wt.dir) => git.probe(place, { path, mainPath: w.repo.dir, status: true, ancestorOf }).then((p) => p.rewritten);
  assert.equal(await ask(c3), false);
  assert.equal(await ask(c2), false);
  assert.equal(await ask(''), null);
  assert.equal(await ask('f'.repeat(40)), true);
  assert.equal(await ask(c3, `${wt.dir}-gone`), null);
  sync(wt);
  assert.equal(await ask(c3), true);
});

test('patchIds pairs a rebased commit with its original and leaves a changed one unpaired', async () => {
  // Invariant: git.patchIds gives the original and its rebase the same id, a commit whose change differs another, and no id for a sha missing from the store.
  const { wt, c1, c2 } = await branch();
  const place = { system: 'local', remoteId: null, path: wt.dir };
  sync(wt);
  const main = w.repo.git('rev-parse', 'main');
  const head = wt.git('rev-parse', 'HEAD');
  const ids = await git.patchIds(place, c1, main, head, 10);
  assert.equal(ids.size, 4, 'c1, then the three rebased commits');
  assert.equal(ids.get(bySubject(wt, 'c1')), ids.get(c1));
  assert.notEqual(ids.get(bySubject(wt, 'c2')), ids.get(c1));
  assert.equal((await git.patchIds(place, 'f'.repeat(40), main, head, 10)).has('f'.repeat(40)), false);
  assert.equal((await git.patchIds(place, c2, main, head, 1)).size, 2, 'the range is capped');
});

/** A worktree whose cc base branch is `name` (a branch at main), with two own commits. */
async function onBaseBranch(name) {
  w = await world();
  w.repo.git('branch', name, 'main');
  const wt = w.addWorktree();
  w.cc.state.worktrees.app[0].baseBranch = name;
  wt.commit({ 'a.js': editLines({ 2: 'two' }) }, 'c1');
  wt.commit({ 'n.js': 'n1\n' }, 'c2');
  const upstream = () => {
    w.repo.commit({ 'up.txt': 'upstream\n' }, 'upstream');
    w.repo.git('branch', '-f', name, 'main');
    wt.git('rebase', '-q', name);
  };
  return { wt, upstream };
}

test('a branch base named all-hex is a ref: the review follows a rebase onto it with no remap', async () => {
  // Invariant: ref-vs-commit is decided by resolution, not by shape: a branch named `deadbeef` (the default base of a worktree
  // based on it) re-resolves through merge-base like any branch, so the follow moves the review and never blocks or remaps it.
  const { upstream } = await onBaseBranch('deadbeef');
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  assert.equal(review.target.base, 'deadbeef');
  upstream();
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.followBlocked, got.review.synced.baseRemapped, got.review.target.base], [2, null, null, 'deadbeef']);
  assert.deepEqual(paths(got), ['a.js', 'n.js'], 'no upstream change in the range');
});

test('a manual refresh over a rebase onto an all-hex branch base reports no kept base', async () => {
  // Invariant: Refresh plans an all-hex ref base as a ref too: synced, with neither notFollowed nor baseRemapped.
  const { upstream } = await onBaseBranch('20240101');
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  upstream();
  const res = ok(await reviews.refreshReview(review.id, HUMAN));
  assert.deepEqual([res.round, res.synced, 'notFollowed' in res, 'baseRemapped' in res], [2, true, false, false]);
  assert.equal(rounds(review.id).at(-1).sync.notFollowed, null);
});

test('open_review with the sha a review was opened on reuses it after a follow remapped its base', async () => {
  // Invariant: reuse matches the base the review was opened with (requestedBase) as well as its current one, so a remap by a followed rewrite never makes open_review create a duplicate.
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  sync(wt);
  assert.notEqual(ok(await reviews.getReview(review.id)).review.target.base, c1);
  const again = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  assert.deepEqual([again.reused, again.review.id], [true, review.id]);
  const byNew = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: bySubject(wt, 'c1') }, HUMAN));
  assert.deepEqual([byNew.reused, byNew.review.id], [true, review.id]);
  assert.equal(store.list().length, 1);
});

test('a rewritten range whose diff is too large blocks DIFF_TOO_LARGE once; the next read costs only its PROBE', async () => {
  // Invariant: a diff over the limit is final for that HEAD: recorded as followBlocked (review otherwise untouched), not retried, so later reads cost the one PROBE a read always costs and write nothing.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  const before = store.read(review.id);
  sync(wt);
  const tooLarge = { status: 422, body: { error: 'exec: output too large', code: 'EXEC_OUTPUT_TOO_LARGE', limitBytes: 1 } };
  w.cc.state.execHook = (b) => (b.argv.includes('--full-index') ? tooLarge : null);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.followBlocked.code, got.review.followBlocked.headSha], [1, 'DIFF_TOO_LARGE', wt.git('rev-parse', 'HEAD')]);
  const stored = store.read(review.id);
  assert.deepEqual({ ...stored, followBlocked: null, rev: before.rev }, before, 'only followBlocked changed');
  const again = await execsOf(() => reviews.getReview(review.id));
  ok(again.value);
  assert.equal(again.execs.length, 1);
  assert.ok(isProbe(again.execs[0]));
  assert.equal(store.read(review.id).rev, stored.rev);
});

test('patchIds refuses anything but object names, before running anything', async () => {
  // Invariant: the script hands its commits to git as revisions, so patchIds takes hex object names only (a value like `--output=…` would be an option): BAD_REF, and no exec.
  const { wt, c1 } = await branch();
  const place = { system: 'local', remoteId: null, path: wt.dir };
  const head = wt.git('rev-parse', 'HEAD');
  for (const args of [[`--output=${wt.dir}/x`, c1, head], [c1, '-p', head], [c1, c1, 'HEAD'], [c1, c1, `${head} --all`]]) {
    const { value, execs } = await execsOf(() => git.patchIds(place, ...args, 10).catch((e) => e));
    assert.equal(value.code, 'BAD_REF', JSON.stringify(args));
    assert.equal(execs.length, 0);
  }
  assert.equal((await git.patchIds(place, c1, c1, head, 0).catch((e) => e)).code, 'INVALID_ARGUMENT');
});

test('a sha base on a merge commit follows a --rebase-merges rebase to the recreated merge', async () => {
  // Invariant: a merge's patch id is its diff against its first parent (`-m --first-parent`), on both sides, so a merge
  // base recreated by a merge-preserving rebase is found by patch id, and the range is still the commits after it.
  w = await world();
  const wt = w.addWorktree();
  wt.commit({ 'a.js': editLines({ 2: 'two' }) }, 'c1');
  wt.git('checkout', '-q', '-b', 'side');
  wt.commit({ 'x.txt': 'x\n' }, 's1');
  wt.commit({ 'y.txt': 'y\n' }, 's2');
  wt.git('checkout', '-q', 'br-feature');
  wt.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  const merge = wt.git('rev-parse', 'HEAD');
  wt.commit({ 'b.js': editLines({ 3: 'b-three' }, 10) }, 'c3');
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: merge }, HUMAN));
  assert.deepEqual(paths(ok(await reviews.getReview(review.id))), ['b.js']);
  w.repo.commit({ 'up.txt': 'upstream\n' }, 'upstream');
  wt.git('rebase', '-q', '--rebase-merges', 'main');
  const recreated = bySubject(wt, 'merge side');
  assert.notEqual(recreated, merge);
  assert.equal(wt.git('rev-list', '--parents', '-n1', recreated).split(' ').length, 3, 'still a merge');
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.followBlocked, got.review.target.base], [2, null, recreated]);
  assert.deepEqual(got.review.synced.baseRemapped, { from: merge, to: recreated });
  assert.deepEqual(paths(got), ['b.js']);
});

test('a patch-id read over the size limit blocks DIFF_TOO_LARGE; the read answers the old round and the next costs one PROBE', async () => {
  // Invariant: DIFF_TOO_LARGE from planning the base (patchIds) is as final for that HEAD as from the new snapshot: recorded
  // as followBlocked with the HEAD, never a failed read, and not retried, so the next read costs its one PROBE and writes nothing.
  const { wt, c1 } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: c1 }, HUMAN));
  sync(wt);
  const tooLarge = { status: 422, body: { error: 'exec: output too large', code: 'EXEC_OUTPUT_TOO_LARGE', limitBytes: 1 } };
  w.cc.state.execHook = (b) => (b.argv[0] === 'sh' && b.argv[2].includes('patch-id') ? tooLarge : null);
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.headMoved, got.review.followBlocked.code, got.review.followBlocked.headSha], [1, true, 'DIFF_TOO_LARGE', wt.git('rev-parse', 'HEAD')]);
  assert.deepEqual(paths(got), ['b.js', 'n.js'], 'the stale round is served');
  ok(await threads.listThreads(review.id, {}));
  const rev = store.read(review.id).rev;
  const again = await execsOf(() => reviews.getReview(review.id));
  ok(again.value);
  assert.equal(again.execs.length, 1);
  assert.ok(isProbe(again.execs[0]));
  assert.equal(store.read(review.id).rev, rev);
});

test('a sha base abbreviated below seven characters is still a commit and is remapped', async () => {
  // Invariant: every hex base shorter than a full object name (git accepts 4+) goes through refOf: one that names no ref is a commit, so a rewrite remaps it rather than silently widening the range.
  const { wt, c1 } = await branch();
  const short = c1.slice(0, 5);
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature', base: short }, HUMAN));
  assert.equal(review.target.base, short);
  sync(wt);
  const c1x = bySubject(wt, 'c1');
  const got = ok(await reviews.getReview(review.id));
  assert.deepEqual([got.review.round, got.review.target.base, got.review.synced.baseRemapped], [2, c1x, { from: short, to: c1x }]);
  assert.deepEqual(paths(got), ['b.js', 'n.js']);
});

test('threads an auto-follow makes outdated carry the closed record: a resolved one stays closed, an open one can be closed and reopened', async () => {
  // Invariant: the automatic follow outdates through the same path as a refresh (goOutdated): a resolved thread keeps its
  // resolution as `closed`, an open one gets `closed: null` and can then be closed and reopened (status stays outdated);
  // counts and the outdated filter of list_threads hold both, after the follow and after each close.
  const { wt } = await branch();
  const { review } = ok(await reviews.openReview({ project: 'app', worktree: 'feature' }, HUMAN));
  const open = ok(await threads.annotate(review.id, HUMAN, { anchor: at('a.js', 2), kind: 'comment', body: 'still open' })).thread.id;
  const done = ok(await threads.annotate(review.id, HUMAN, { anchor: at('a.js', 2), kind: 'finding', severity: 'minor', body: 'fixed already' })).thread.id;
  ok(await threads.setThreadStatus(review.id, done, { status: 'resolved', disposition: 'fixed' }));
  rewriteC1(wt, { 1: 'ONE', 2: 'TWO', 3: 'THREE', 4: 'FOUR', 5: 'FIVE' }); // the lines and their context change: outdated
  const listed = ok(await threads.listThreads(review.id, { status: 'outdated' })); // this read follows the rewrite
  assert.deepEqual(listed.threads.map((t) => t.id).sort(), [done, open].sort());
  assert.equal(listed.counts.outdated, 2);
  const byId = (id) => store.read(id).threads;
  const closedOf = (tid) => byId(review.id).find((t) => t.id === tid).closed;
  assert.equal(rounds(review.id).at(-1).sync.report.threads.outdated, 2);
  assert.deepEqual([closedOf(done).disposition, closedOf(done).by, closedOf(open)], ['fixed', { kind: 'human' }, null]);
  const closed = ok(await threads.setClosed(review.id, open, { closed: true }));
  assert.deepEqual([closed.thread.status, closed.thread.closed.by], ['outdated', { kind: 'human' }]);
  ok(await threads.setClosed(review.id, open, { closed: false }));
  assert.equal(closedOf(open), null);
  const after = ok(await threads.listThreads(review.id, { status: 'outdated' }));
  assert.deepEqual([after.threads.length, after.counts.outdated, after.counts.open], [2, 2, 0]);
});
