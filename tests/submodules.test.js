// A submodule's changed files inside the parent's range and commit reviews: where they are read from, what stands in for
// them when they cannot be read, and that every review feature reaches them.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, HUMAN, agent, editLines } from './_world.js';
import { makeRepo, bindRepo, addSubmodule, initSubmodules, commitReference, gitDirSig, lines, localPlace } from './_git.js';
import { buildSnapshot } from '../src/snapshot.js';
import { parseDiff } from '../src/diff.js';
import { DIFF_FLAGS } from '../src/git.js';
import * as reviews from '../src/reviews.js';
import * as threads from '../src/threads.js';
import * as groups from '../src/groups.js';
import * as store from '../src/store.js';
import * as inbox from '../src/inbox.js';
import { previewSubmission } from '../src/submissions.js';
import { compareRounds } from '../src/compare.js';
import { handle } from '../src/mcp.js';

const NOT_INITIALISED = 'the submodule is not initialised in this checkout';
const COMMIT_MISSING = 'a commit the reference names is not in the local copy of the submodule';
const UNREADABLE = 'git could not read the submodule';
const CONVERSION = "the project's own files at this path were replaced by, or replace, the submodule";
const FOO = 'libs/foo';

let w;
const cleanups = [];
afterEach(() => { w?.cleanup(); w = null; while (cleanups.length) cleanups.pop()(); });

const ok = (res) => { assert.equal(res.ok, true, JSON.stringify(res).slice(0, 400)); return res; };
const other = (files) => { const r = makeRepo(); cleanups.push(() => r.cleanup()); r.commit(files); return r; };
const library = () => other({ 'src/a.c': lines(20, 'a'), 'keep.c': 'k1\nk2\n', 'old name.c': lines(12, 'o') });
/** The world with a submodule at libs/foo committed on main (unless `add` is false), and its upstream. */
async function withSubmodule({ system, name, add = true } = {}) {
  w = await world(system ? { system } : {});
  const lib = library();
  if (!add) return { lib };
  const foo = addSubmodule(w.repo, lib, FOO, { name });
  w.repo.commit({}, 'add submodule');
  return { lib, foo };
}
/** A linked worktree with its submodules checked out. */
function worktree(name = 'feature') {
  const wt = w.addWorktree(name);
  initSubmodules(wt);
  return { wt, foo: bindRepo(path.join(wt.dir, FOO), () => {}) };
}
const open = async (args = {}) => ok(await reviews.openReview({ project: 'app', worktree: 'feature', ...args }, HUMAN)).review;
const filesOf = async (id) => ok(await reviews.getReview(id)).files;
const fileOf = (files, p) => files.find((f) => f.path === p);
const paths = (files) => files.map((f) => f.path);
const hunksOf = async (id, file) => ok(await reviews.diff(id, { file })).files[0].hunks;
const EDIT = { 'src/a.c': lines(20, 'a').replace('a3\n', 'a3 edited\n'), 'src/new.c': 'n1\nn2\n' };

for (const system of [undefined, 'docker']) {
  test(`a moved submodule lists its files after the reference row and they take part in the review (${system ?? 'local'})`, async () => {
    // Invariant: in a linked worktree, whose submodule commit exists nowhere else, the submodule's files follow the
    // reference row under its path with hunks, line reads, counts, verdicts and line and file threads of their own.
    await withSubmodule({ system });
    const { wt, foo } = worktree();
    foo.commit(EDIT);
    wt.commit({ 'z.txt': 'z\n' }, 'bump');
    const { id } = await open();
    const files = await filesOf(id);
    assert.deepEqual(files.map((f) => [f.path, f.status, f.submodule, f.submoduleNote]), [
      [FOO, 'modified', null, null],
      ['libs/foo/src/a.c', 'modified', FOO, null],
      ['libs/foo/src/new.c', 'added', FOO, null],
      ['z.txt', 'added', null, null],
    ]);

    const diff = ok(await reviews.diff(id, {})).files;
    assert.deepEqual(fileOf(diff, 'libs/foo/src/a.c').lineCount, { old: 20, new: 20 });
    const [hunk] = fileOf(diff, 'libs/foo/src/a.c').hunks;
    assert.ok(hunk.lines.some((l) => l.t === 'add' && l.text === 'a3 edited'));
    const line = async (p, side) => ok(await reviews.fileLines(id, { path: p, side, start: 1, end: 1 })).lines[0].text;
    assert.equal((await reviews.fileLines(id, { path: 'libs/foo/src/a.c', side: 'old', start: 3, end: 3 })).lines[0].text, 'a3');
    assert.equal((await reviews.fileLines(id, { path: 'libs/foo/src/a.c', side: 'new', start: 3, end: 3 })).lines[0].text, 'a3 edited');
    assert.equal(await line('libs/foo/keep.c', 'new'), 'k1', 'an unchanged file of the changed submodule');
    assert.equal(await line(FOO, 'new'), `Subproject commit ${foo.git('rev-parse', 'HEAD')}`);

    ok(await reviews.setVerdict(id, hunk.id, 'accepted'));
    const annotate = async (anchor) => ok(await threads.annotate(id, HUMAN, { anchor, kind: 'comment', body: 'see libs/foo/keep.c#L2' })).thread;
    const onLine = await annotate({ kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 });
    assert.equal(onLine.anchor.hunkId, hunk.id);
    await annotate({ kind: 'file', file: 'libs/foo/src/new.c' });
    await annotate({ kind: 'lines', file: FOO, side: 'new', startLine: 1 });
    const after = await filesOf(id);
    assert.equal(fileOf(after, 'libs/foo/src/a.c').verdicts.accepted, 1);
    for (const p of [FOO, 'libs/foo/src/a.c', 'libs/foo/src/new.c']) assert.equal(fileOf(after, p).threads.open, 1, p);

    const got = await handle({ tool: 'get_hunk', arguments: { review: id, file: 'libs/foo/src/a.c', line: 3 }, caller: { sessionId: 's-a', project: 'app' }, format: 'json' });
    assert.deepEqual(got.body.structured.hunks.map((h) => [h.id, h.verdict, h.threadIds]), [[hunk.id, 'accepted', [onLine.id]]]);
    const listed = ok(await threads.listThreads(id, {})).threads.find((t) => t.id === onLine.id);
    assert.deepEqual(listed.messages[0].excerpts[0].lines, [{ n: 2, text: 'k2' }], 'a citation into the submodule resolves');
  });
}

test('an added submodule lists every file as added, a removed one every file as deleted with its old lines, whatever its name', async () => {
  // Invariant: a side without the submodule reads as empty; a removed submodule is read from the store its .gitmodules
  // name points at (here a name with a space, unlike the path), which has no worktree left.
  const { lib } = await withSubmodule({ add: false });
  addSubmodule(w.repo, lib, FOO, { name: 'my lib' });
  const added = w.repo.commit({}, 'add');
  w.repo.git('rm', '-q', FOO);
  const removed = w.repo.commit({}, 'remove');
  const own = ['libs/foo/keep.c', 'libs/foo/old name.c', 'libs/foo/src/a.c'];
  for (const [sha, status, side, gone] of [[added, 'added', 'new', 'old'], [removed, 'deleted', 'old', 'new']]) {
    const { id } = await open({ worktree: undefined, kind: 'commit', sha });
    const files = (await filesOf(id)).filter((f) => f.path.startsWith(FOO));
    assert.deepEqual(files.map((f) => [f.path, f.status]), [[FOO, status], ...own.map((p) => [p, status])]);
    assert.equal(fileOf(files, FOO).submoduleNote, null);
    assert.deepEqual(ok(await reviews.fileLines(id, { path: 'libs/foo/keep.c', side })).lines.map((l) => l.text), ['k1', 'k2']);
    assert.equal((await reviews.fileLines(id, { path: 'libs/foo/keep.c', side: gone })).code, 'FILE_NOT_IN_DIFF');
  }
});

test('an uninitialised submodule and a commit missing from it leave the reference row with a note, and their files show once they can be read', async () => {
  // Invariant: unreadable contents never fail the review or touch its other files, the note says which case it is, and
  // neither answer is cached: after `submodule update` the next read lists the files.
  const { lib } = await withSubmodule();
  const next = lib.commit(EDIT);
  fs.rmSync(path.join(w.repo.dir, '.git', 'modules'), { recursive: true });
  const wt = w.addWorktree();
  wt.write('z.txt', 'z\n');
  wt.git('add', 'z.txt');
  commitReference(wt, FOO, next);
  const { id } = await open();
  const row = async () => (await filesOf(id)).map((f) => [f.path, f.submoduleNote]);
  assert.deepEqual(await row(), [[FOO, NOT_INITIALISED], ['z.txt', null]]);

  const at = path.join(wt.dir, FOO);
  initSubmodules(wt);
  const foo = bindRepo(at, () => {});
  const shown = [[FOO, null], ['libs/foo/src/a.c', null], ['libs/foo/src/new.c', null], ['z.txt', null]];
  assert.deepEqual(await row(), shown);

  const later = lib.commit({ 'src/new.c': 'n1\nn2\nn3\n' });
  commitReference(wt, FOO, later);
  ok(await reviews.refreshReview(id, HUMAN));
  assert.deepEqual(await row(), [[FOO, COMMIT_MISSING], ['z.txt', null]]);
  foo.git('-c', 'protocol.file.allow=always', 'fetch', '-q', 'origin');
  assert.deepEqual(await row(), shown);
});

test('after its worktree is deleted, a review notes the lost submodule commit, or still shows the files when the main checkout has it', async () => {
  // Invariant: the last place searched is the main checkout's own submodule store.
  const { lib, foo: mainFoo } = await withSubmodule();
  const { wt, foo } = worktree();
  foo.commit(EDIT);
  wt.commit({}, 'bump');
  const { id } = await open();
  assert.equal((await filesOf(id)).length, 3);
  const pushed = lib.commit(EDIT);
  const two = worktree('two');
  two.foo.git('-c', 'protocol.file.allow=always', 'fetch', '-q', 'origin');
  two.foo.git('checkout', '-q', pushed);
  two.wt.commit({}, 'bump');
  const kept = await open({ worktree: 'two' });
  mainFoo.git('-c', 'protocol.file.allow=always', 'fetch', '-q', 'origin');
  // A commit only the worktree had: made distinct from the pushed one, whose fixed dates would give it the same sha.
  foo.commit({ 'only-here.c': 'x\n' }, 'unpushed');
  wt.commit({}, 'bump again');
  ok(await reviews.refreshReview(id, HUMAN));
  wt.destroy();
  two.wt.destroy();
  assert.deepEqual((await filesOf(id)).map((f) => [f.path, f.submoduleNote]), [[FOO, COMMIT_MISSING]]);
  assert.deepEqual(paths(await filesOf(kept.id)), [FOO, 'libs/foo/src/a.c', 'libs/foo/src/new.c']);
});

const remove = (dir) => fs.rmSync(dir, { recursive: true });
const empty = (dir) => { remove(dir); fs.mkdirSync(dir); };
for (const [how, lose, where] of [['removed', remove, 'worktree'], ['emptied', empty, 'main checkout']]) {
  test(`a submodule checkout ${how} after the review was read in the ${where} is read from its store on every view`, async () => {
    // Invariant: a kept snapshot whose submodule is no longer where it was read is not served: the next read of the current
    // round, a past round, a comparison and the commit filter each find the contents in the store, and a refresh agrees.
    const { foo: mainFoo } = await withSubmodule();
    const { wt, foo } = where === 'worktree' ? worktree() : { wt: w.repo, foo: mainFoo };
    foo.commit({ 'u.c': lines(7, how) });
    const base = wt.commit({}, 'base');
    foo.commit({ 'u.c': lines(7, how).replace(`${how}2\n`, 'two\n') });
    const first = wt.commit({}, 'bump');
    const { id } = await open({ worktree: where === 'worktree' ? 'feature' : undefined, base });
    foo.commit({ 'n.c': 'n1\n' });
    wt.commit({}, 'bump again');
    ok(await reviews.refreshReview(id, HUMAN));
    const views = {
      detail: () => reviews.getReview(id), round: () => reviews.diff(id, { round: 1 }), compare: () => compareRounds(id, { from: 1, to: 2 }), commit: () => reviews.diff(id, { commit: first }),
    };
    const read = async () => {
      const out = {};
      for (const [name, view] of Object.entries(views)) out[name] = ok(await view()).files.map((f) => [f.path, f.submoduleNote]);
      return out;
    };
    const before = await read();
    assert.ok(before.detail.some(([p]) => p === 'libs/foo/u.c'));

    lose(foo.dir);
    assert.equal(ok(await reviews.fileLines(id, { path: 'libs/foo/u.c', side: 'new', start: 2, end: 2 })).lines[0].text, 'two');
    assert.deepEqual(fileOf(ok(await reviews.diff(id, {})).files, 'libs/foo/u.c').lineCount, { old: 7, new: 7 });
    assert.deepEqual(await read(), before);
    assert.equal(ok(await reviews.refreshReview(id, HUMAN)).unchanged, true);
  });
}

test('a kept snapshot whose submodule lost only its base commit is read from a store that still has both', async () => {
  // Invariant: a snapshot is served only while the place it was read from has the old commit as well as the new one.
  const { foo: mainFoo } = await withSubmodule();
  const { wt, foo } = worktree();
  const old = foo.commit({ 'u.c': lines(6, 'base') });
  const base = wt.commit({}, 'base');
  const next = foo.commit({ 'u.c': lines(6, 'base').replace('base2\n', 'two\n') });
  wt.commit({}, 'bump');
  mainFoo.git('fetch', '-q', foo.dir, 'HEAD');
  const { id } = await open({ base });
  const before = await filesOf(id);
  fs.rmSync(path.join(foo.git('rev-parse', '--absolute-git-dir'), 'objects', old.slice(0, 2), old.slice(2)));
  assert.throws(() => foo.git('cat-file', '-e', old));
  foo.git('cat-file', '-e', next);
  assert.equal(ok(await reviews.fileLines(id, { path: 'libs/foo/u.c', side: 'old', start: 2, end: 2 })).lines[0].text, 'base2');
  assert.deepEqual(fileOf(ok(await reviews.diff(id, {})).files, 'libs/foo/u.c').lineCount, { old: 6, new: 6 });
  assert.deepEqual(await filesOf(id), before);
});

test('decisions inside a submodule whose contents are gone keep counting in the inbox, the list, the review and the prompt, until a refresh', async () => {
  // Invariant: losing a submodule's copy after the review was read gives the reference row with its note, never an error, and
  // changes no tally (an undecided hunk inside still counts as pending) and no blocker; only an explicit refresh resets the
  // verdicts inside, and says so.
  await withSubmodule();
  w.session('s-a');
  const { wt, foo } = worktree();
  foo.commit({ ...EDIT, 'keep.c': 'k1\nk2 edited\n' }); // the hunk in keep.c stays undecided
  wt.commit({ 'z.txt': 'z\n' }, 'bump');
  const { id } = await open({ recipient: 's-a' });
  const [bad] = await hunksOf(id, 'libs/foo/src/a.c');
  const [good] = await hunksOf(id, 'libs/foo/src/new.c');
  ok(await reviews.setVerdict(id, bad.id, 'rejected'));
  ok(await reviews.setVerdict(id, good.id, 'accepted'));
  const everywhere = async () => {
    const listed = ok(await reviews.listReviews({ project: 'app' })).reviews.find((r) => r.id === id);
    const { review } = ok(await reviews.getReview(id));
    const { body } = await handle({ tool: 'get_review', arguments: { review: id }, caller: { sessionId: 's-a', project: 'app' }, format: 'json' });
    const { recap } = ok(await previewSubmission(id));
    return {
      hunks: [ok(await inbox.listInbox()).reviews.find((r) => r.id === id).hunks, listed.counts.hunks, review.counts.hunks, body.structured.review.counts.hunks, recap.hunks],
      blockers: [listed.mergeBlockers, review.mergeBlockers, body.structured.review.mergeBlockers],
    };
  };
  const agreed = { hunks: Array(5).fill({ pending: 3, accepted: 1, rejected: 1 }), blockers: [1, 1, 1] };
  assert.deepEqual(await everywhere(), agreed);

  remove(foo.git('rev-parse', '--absolute-git-dir'));
  remove(foo.dir);
  assert.deepEqual(ok(await reviews.diff(id, {})).files.map((f) => [f.path, f.submoduleNote]), [[FOO, COMMIT_MISSING], ['z.txt', null]]);
  assert.equal((await reviews.fileLines(id, { path: 'libs/foo/src/a.c' })).code, 'FILE_NOT_IN_DIFF');
  assert.deepEqual(await everywhere(), agreed);
  const { recap } = ok(await previewSubmission(id));
  assert.match(recap.text, /1 accepted, 1 rejected, 3 not reviewed yet/);
  assert.deepEqual(recap.undecided.map((u) => u.path), [FOO, 'z.txt'], 'only a listed hunk can be gone to');
  await store.mutate(id, async (rv) => { rv.rounds[0].hunkIds = null; }); // a round stored before ids were kept
  assert.deepEqual((await everywhere()).blockers, [1, 1, 1]);

  wt.commit({ 'z.txt': 'z2\n' }, 'unrelated');
  assert.equal(ok(await reviews.refreshReview(id, HUMAN)).hunks.reset, 2);
  assert.deepEqual((await everywhere()).blockers, [0, 0, 0]);
});

test('a System that cannot answer refuses a cached submodule review, which reads again once it can', async () => {
  // Invariant: no answer is not "gone": the read is refused, nothing stored changes, and the next answered read finds the contents.
  await withSubmodule({ system: 'docker' });
  const { wt, foo } = worktree();
  foo.commit(EDIT);
  wt.commit({}, 'bump');
  const { id } = await open();
  const shown = paths(await filesOf(id));
  const [hunk] = await hunksOf(id, 'libs/foo/src/a.c');
  ok(await reviews.setVerdict(id, hunk.id, 'rejected'));
  const before = store.read(id);
  remove(foo.dir);
  w.cc.state.execHook = () => UNANSWERED.SYSTEM_UNREACHABLE;
  assert.equal((await reviews.diff(id, {})).code, 'SYSTEM_UNREACHABLE');
  const { review } = ok(await reviews.getReview(id));
  assert.deepEqual([review.snapshotError, review.mergeBlockers], ['SYSTEM_UNREACHABLE', 1]);
  assert.deepEqual(store.read(id), before);
  w.cc.state.execHook = null;
  assert.deepEqual(paths(await filesOf(id)), shown);
});

test('a folder that became a submodule, and a submodule that became a folder, show the project\'s own files and a note', async () => {
  // Invariant: when the project's diff has files under the submodule's path (a file moved out of it included), only those
  // are listed, and their lines are read from the project.
  const { lib } = await withSubmodule({ add: false });
  w.repo.commit({ 'libs/foo/own.c': 'own1\n', 'libs/foo/away.c': lines(12, 'w') });
  fs.mkdirSync(path.join(w.repo.dir, 'src'));
  w.repo.git('mv', 'libs/foo/away.c', 'src/away.c');
  w.repo.git('rm', '-q', 'libs/foo/own.c');
  addSubmodule(w.repo, lib, FOO);
  const toSubmodule = w.repo.commit({}, 'to submodule');
  w.repo.git('rm', '-q', FOO);
  const toFolder = w.repo.commit({ 'libs/foo/own.c': 'own2\n' }, 'to folder');
  w.repo.git('rm', '-q', 'libs/foo/own.c');
  w.repo.commit({ 'libs/foo/away.c': lines(12, 'w') }, 'folder again');
  w.repo.git('mv', 'libs/foo/away.c', 'src/moved.c');
  commitReference(w.repo, FOO, lib.git('rev-parse', 'HEAD'));
  const onlyMovedOut = w.repo.git('rev-parse', 'HEAD');

  const read = async (sha) => {
    const { id } = await open({ worktree: undefined, kind: 'commit', sha });
    const files = (await filesOf(id)).filter((f) => f.path !== '.gitmodules');
    return { id, rows: files.map((f) => [f.path, f.status, f.submoduleNote]) };
  };
  assert.deepEqual((await read(toSubmodule)).rows, [[FOO, 'added', CONVERSION], ['libs/foo/own.c', 'deleted', null], ['src/away.c', 'renamed', null]]);
  assert.deepEqual((await read(toFolder)).rows, [[FOO, 'deleted', CONVERSION], ['libs/foo/own.c', 'added', null]]);
  const out = await read(onlyMovedOut);
  assert.deepEqual(out.rows, [[FOO, 'added', CONVERSION], ['src/moved.c', 'renamed', null]]);
  assert.equal(ok(await reviews.fileLines(out.id, { path: 'src/moved.c', side: 'old', start: 1, end: 1 })).lines[0].text, 'w1');
});

test('a file replaced by a submodule at its own path keeps its old content readable beside the reference', async () => {
  // Invariant: at one path that is a file before and a submodule after, each side reads what that side holds.
  const { lib } = await withSubmodule({ add: false });
  w.repo.commit({ 'dep': 'was a file\n' });
  w.repo.git('rm', '-q', 'dep');
  const dep = addSubmodule(w.repo, lib, 'dep');
  const { id } = await open({ worktree: undefined, kind: 'commit', sha: w.repo.commit({}, 'swap') });
  const line = async (side) => ok(await reviews.fileLines(id, { path: 'dep', side })).lines.map((l) => l.text);
  assert.deepEqual(await line('old'), ['was a file']);
  assert.deepEqual(await line('new'), [`Subproject commit ${dep.git('rev-parse', 'HEAD')}`]);
  assert.ok(fileOf(await filesOf(id), 'dep/keep.c'));
});

test('a submodule diff over the size limit becomes a note, not a refused review', async () => {
  // Invariant: the limit applies to each submodule's diff by itself, and going over it leaves the rest of the review.
  await withSubmodule();
  const { wt, foo } = worktree();
  const from = wt.git('rev-parse', 'HEAD');
  foo.commit({ 'big.txt': lines(2000, 'big ') });
  const to = wt.commit({ 'z.txt': 'z\n' }, 'bump');
  const at = localPlace(wt.dir);
  const snap = await buildSnapshot({ kind: 'range', repo: at, checkout: at, baseSha: from, headSha: to, limits: { maxDiffBytes: 4000 } });
  assert.deepEqual(snap.files.map((f) => [f.path, f.submoduleNote]), [[FOO, "the submodule's diff is over the size limit"], ['z.txt', undefined]]);
});

const inSubmodule = (foo) => (b) => b.argv.includes(foo.dir);
const UNANSWERED = {
  SYSTEM_UNREACHABLE: { status: 502, body: { error: 'down', code: 'SYSTEM_UNREACHABLE' } },
  GIT_TIMEOUT: { status: 504, body: { error: 'slow', code: 'EXEC_TIMEOUT' } },
  CONDUCTOR_UNAVAILABLE: 'reset',
};
for (const [code, answer] of Object.entries(UNANSWERED)) {
  for (const [which, marker] of [['diff', '--full-index'], ['renames', '--name-status']]) {
    test(`a refresh whose submodule ${which} call meets ${code} is refused and changes nothing`, async () => {
      // Invariant: "could not ask" is never read as "no contents", which would reset the verdicts and outdate the threads inside.
      await withSubmodule();
      const { wt, foo } = worktree();
      foo.commit(EDIT);
      wt.commit({}, 'bump');
      const { id } = await open();
      const [hunk] = await hunksOf(id, 'libs/foo/src/a.c');
      ok(await reviews.setVerdict(id, hunk.id, 'accepted'));
      ok(await threads.annotate(id, HUMAN, { anchor: { kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 }, kind: 'comment', body: 'x' }));
      foo.commit({ 'keep.c': 'k1\nk2\nk3\n' });
      wt.commit({}, 'bump again');
      const before = store.read(id);
      const mine = inSubmodule(foo);
      w.cc.state.execHook = (b) => (mine(b) && b.argv.includes(marker) ? answer : null);
      const res = await reviews.refreshReview(id, HUMAN);
      assert.equal(res.code, code);
      assert.deepEqual(store.read(id), before);
      w.cc.state.execHook = null;
      ok(await reviews.refreshReview(id, HUMAN));
      assert.equal(store.read(id).verdicts[hunk.id].verdict, 'accepted');
    });
  }
}

test('git failing inside the submodule becomes a note that the next read replaces', async (t) => {
  // Invariant: a failure of git itself in the submodule degrades that submodule only, is logged, and is not cached.
  await withSubmodule();
  const { wt, foo } = worktree();
  foo.commit(EDIT);
  wt.commit({ 'z.txt': 'z\n' }, 'bump');
  const mine = inSubmodule(foo);
  const warn = t.mock.method(console, 'warn', () => {});
  const failed = { status: 200, body: { exitCode: 128, stdout: '', stderr: Buffer.from('fatal: broken').toString('base64') } };
  w.cc.state.execHook = (b) => (mine(b) ? failed : null);
  const { id } = await open();
  assert.deepEqual((await filesOf(id)).map((f) => [f.path, f.submoduleNote]), [[FOO, UNREADABLE], ['z.txt', null]]);
  assert.ok(warn.mock.calls.length > 0);
  w.cc.state.execHook = null;
  assert.deepEqual(paths(await filesOf(id)), [FOO, 'libs/foo/src/a.c', 'libs/foo/src/new.c', 'z.txt']);
});

test('no git setting of the repository changes which submodule files show', async () => {
  // Invariant: `ignore = all` (in .gitmodules or the config) and `diff.submodule` neither hide the reference row nor change its shape.
  await withSubmodule();
  const { wt, foo } = worktree();
  const base = wt.git('rev-parse', 'HEAD');
  foo.commit(EDIT);
  const head = wt.commit({}, 'bump');
  // A clone at another path reads the same commits under other settings, past the snapshot cache.
  const read = async (name, setup) => {
    const co = w.addWorktree(name);
    co.git('checkout', '-q', '--detach', head);
    fs.cpSync(path.join(wt.dir, FOO), path.join(co.dir, FOO), { recursive: true, filter: (p) => path.basename(p) !== '.git' });
    fs.cpSync(foo.git('rev-parse', '--absolute-git-dir'), path.join(co.dir, FOO, '.git'), { recursive: true });
    fs.writeFileSync(path.join(co.dir, FOO, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
    setup(co);
    const at = localPlace(co.dir);
    const { files } = await buildSnapshot({ kind: 'range', repo: at, checkout: at, baseSha: base, headSha: head });
    return files;
  };
  const plain = await read('plain', () => {});
  assert.deepEqual(paths(plain), [FOO, 'libs/foo/src/a.c', 'libs/foo/src/new.c']);
  const settings = {
    gitmodules: (co) => co.write('.gitmodules', `${fs.readFileSync(path.join(co.dir, '.gitmodules'), 'utf8')}\tignore = all\n`),
    ignore: () => w.repo.git('config', `submodule.${FOO}.ignore`, 'all'),
    log: () => w.repo.git('config', 'diff.submodule', 'log'),
    diff: () => w.repo.git('config', 'diff.submodule', 'diff'),
  };
  for (const [name, setup] of Object.entries(settings)) assert.deepEqual(await read(name, setup), plain, name);
});

test('a partial clone is read without fetching what it lacks', async () => {
  // Invariant: a read never fetches an object into a submodule's store, even where its config allows the transport: the
  // missing content becomes a note and the store stays as it was.
  const { lib } = await withSubmodule({ add: false });
  const old = lib.git('rev-parse', 'HEAD');
  const next = lib.commit(EDIT);
  lib.git('config', 'uploadpack.allowFilter', 'true');
  lib.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const at = path.join(w.repo.dir, FOO);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  w.repo.git('-c', 'protocol.file.allow=always', 'clone', '-q', '--filter=blob:none', `file://${lib.dir}`, at);
  const foo = bindRepo(at, () => {});
  foo.git('config', 'protocol.file.allow', 'always');
  commitReference(w.repo, FOO, old);
  commitReference(w.repo, FOO, next);
  const before = gitDirSig(at);
  const { id } = await open({ worktree: undefined, kind: 'commit' });
  assert.deepEqual((await filesOf(id)).map((f) => [f.path, f.submoduleNote]), [[FOO, UNREADABLE]]);
  assert.deepEqual(gitDirSig(at), before);
  foo.git('diff', old, next);
  assert.notDeepEqual(gitDirSig(at), before, 'a plain diff would have fetched');
});

test('reviewed content cannot point a submodule read at another repository', async () => {
  // Invariant: a submodule path reached through a symlink, and a submodule name with a `..` component, are never followed,
  // though a repository holding both commits is at the other end.
  const { lib } = await withSubmodule({ add: false });
  const old = lib.git('rev-parse', 'HEAD');
  const next = lib.commit(EDIT);
  const outside = path.join(path.dirname(w.repo.dir), 'outside');
  w.repo.git('clone', '-q', lib.dir, path.join(outside, 'foo'));
  w.repo.write('.gitmodules', '[submodule "../../elsewhere"]\n\tpath = named\n\turl = x\n');
  w.repo.git('add', '.gitmodules');
  for (const sha of [old, next]) {
    w.repo.git('update-index', '--add', '--cacheinfo', `160000,${sha},linked/foo`);
    commitReference(w.repo, 'named', sha);
  }
  fs.symlinkSync(outside, path.join(w.repo.dir, 'linked'));
  fs.mkdirSync(path.join(w.repo.dir, '.git', 'modules'));
  const named = path.join(w.repo.dir, '.git', 'modules', '../../elsewhere');
  w.repo.git('clone', '-q', '--bare', lib.dir, named);
  for (const dir of [path.join(w.repo.dir, 'linked/foo'), named]) for (const sha of [old, next]) w.repo.git('-C', dir, 'cat-file', '-e', sha);
  const { id } = await open({ worktree: undefined, kind: 'commit' });
  assert.deepEqual((await filesOf(id)).map((f) => [f.path, f.submoduleNote]), [['linked/foo', NOT_INITIALISED], ['named', NOT_INITIALISED]]);
});

test('the commit filter, a past round and a round comparison show submodule files, and a thread follows a rename inside the submodule', async () => {
  // Invariant: every read-only view expands the submodule between its own two commits; the renames inside a submodule
  // between two rounds move its threads.
  await withSubmodule();
  const { wt, foo } = worktree();
  foo.commit({ ...EDIT, 'old name.c': lines(12, 'o').replace('o5\n', 'o5 edited\n') });
  const first = wt.commit({}, 'bump');
  const { id } = await open();
  const t = ok(await threads.annotate(id, HUMAN, { anchor: { kind: 'lines', file: 'libs/foo/old name.c', side: 'new', startLine: 5 }, kind: 'comment', body: 'x' })).thread;
  foo.git('mv', 'old name.c', 'new name.c');
  foo.commit({ 'src/new.c': 'n1\nn2\nn3\n' });
  const second = wt.commit({}, 'bump again');
  const moved = ok(await reviews.refreshReview(id, HUMAN));
  assert.equal(moved.threads.outdated, 0);
  assert.equal(store.read(id).threads.find((x) => x.id === t.id).anchor.file, 'libs/foo/new name.c');

  const filter = async (commit) => paths(ok(await reviews.diff(id, { commit })).files);
  assert.deepEqual(await filter(first), [FOO, 'libs/foo/old name.c', 'libs/foo/src/a.c', 'libs/foo/src/new.c']);
  assert.deepEqual(await filter(second), [FOO, 'libs/foo/new name.c', 'libs/foo/src/new.c']);
  assert.deepEqual(paths(ok(await reviews.diff(id, { round: 1 })).files), [FOO, 'libs/foo/old name.c', 'libs/foo/src/a.c', 'libs/foo/src/new.c']);
  const cmp = ok(await compareRounds(id, { from: 1, to: 2 }));
  assert.deepEqual(cmp.files.map((f) => [f.path, f.oldPath, f.submodule]), [[FOO, null, null], ['libs/foo/new name.c', 'libs/foo/old name.c', FOO], ['libs/foo/src/new.c', null, FOO]]);
  assert.ok(fileOf(cmp.files, 'libs/foo/new name.c').threads.some((x) => x.id === t.id));
});

test('refreshing a range review to a submodule commit that cannot be read outdates the open threads inside', async () => {
  // Invariant: only an uncommitted review spares threads under a noted row; a range review moves to a new round, where a thread
  // without its lines is outdated, never left open on lines the round does not have.
  const { lib } = await withSubmodule();
  const { wt, foo } = worktree();
  foo.commit(EDIT);
  wt.commit({ 'z.txt': 'z\n' }, 'bump');
  const { id } = await open();
  const annotate = async (anchor) => ok(await threads.annotate(id, HUMAN, { anchor, kind: 'comment', body: 'x' })).thread.id;
  const inside = [await annotate({ kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 }), await annotate({ kind: 'file', file: 'libs/foo/src/new.c' })];
  const outside = await annotate({ kind: 'file', file: 'z.txt' });
  commitReference(wt, FOO, lib.commit({ 'later.c': 'l\n' }));
  assert.equal(ok(await reviews.refreshReview(id, HUMAN)).threads.outdated, 2);
  assert.equal(fileOf(await filesOf(id), FOO).submoduleNote, COMMIT_MISSING);
  const status = Object.fromEntries(store.read(id).threads.map((t) => [t.id, t.status]));
  assert.deepEqual([...inside, outside].map((t) => status[t]), ['outdated', 'outdated', 'open']);
});

test('viewed marks, verdicts and a group on submodule hunks survive a refresh that does not touch the submodule', async () => {
  // Invariant: submodule hunk ids depend only on the file's project path and its changed lines.
  await withSubmodule();
  const { wt, foo } = worktree();
  foo.commit(EDIT);
  wt.commit({}, 'bump');
  const { id } = await open();
  const file = 'libs/foo/src/a.c';
  const [hunk] = await hunksOf(id, file);
  ok(await reviews.setFileViewed(id, { file, hunkIds: [hunk.id] }));
  ok(await reviews.setVerdict(id, hunk.id, 'accepted'));
  ok(await groups.proposeGroups(id, agent('s-a'), [{ title: 'Library', description: 'd', hunks: [hunk.id] }]));
  wt.commit({ 'a.js': editLines({ 2: 'two' }) }, 'unrelated');
  const res = ok(await reviews.refreshReview(id, HUMAN));
  assert.deepEqual(res.groups, { kept: 1, dropped: 0 });
  assert.equal(res.hunks.reset, 0);
  const after = fileOf(await filesOf(id), file);
  assert.deepEqual([after.viewed, after.verdicts.accepted], [true, 1]);
});

test('a submodule inside a submodule lists its files under the full path', async () => {
  // Invariant: the expansion applies to the submodule's own diff too: rows, `submodule`, line reads and counts at every level.
  const { lib } = await withSubmodule({ add: false });
  const inner = other({ 'deep.c': lines(9, 'd') });
  addSubmodule(lib, inner, 'deps/bar');
  lib.commit({}, 'add inner');
  addSubmodule(w.repo, lib, FOO);
  w.repo.commit({}, 'add submodule');
  const { wt, foo } = worktree();
  const bar = bindRepo(path.join(foo.dir, 'deps/bar'), () => {});
  bar.commit({ 'deep.c': lines(9, 'd').replace('d4\n', 'd4 edited\n') });
  foo.commit({}, 'bump inner');
  wt.commit({}, 'bump');
  const { id } = await open();
  const files = ok(await reviews.diff(id, {})).files;
  assert.deepEqual(files.map((f) => [f.path, f.submodule, f.submoduleNote]), [[FOO, null, null], ['libs/foo/deps/bar', FOO, null], ['libs/foo/deps/bar/deep.c', 'libs/foo/deps/bar', null]]);
  assert.deepEqual(files[2].lineCount, { old: 9, new: 9 });
  assert.equal(ok(await reviews.fileLines(id, { path: 'libs/foo/deps/bar/deep.c', side: 'old', start: 4, end: 4 })).lines[0].text, 'd4');
});

test('a diff without a changed submodule is what git printed, so its stored fingerprint stays valid', async () => {
  // Invariant: expansion adds nothing, not even a null field, to the entries `fingerprint` hashes, though the project has a submodule.
  await withSubmodule();
  const { wt } = worktree();
  const base = wt.git('rev-parse', 'HEAD');
  const head = wt.commit({ 'a.js': editLines({ 2: 'two' }), 'n.js': 'n\n' });
  const at = localPlace(wt.dir);
  const snap = await buildSnapshot({ kind: 'range', repo: at, checkout: at, baseSha: base, headSha: head });
  assert.deepEqual(snap.files, parseDiff(`${wt.git(...DIFF_FLAGS, base, head)}\n`));
});
