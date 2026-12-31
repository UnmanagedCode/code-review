// Edits inside a submodule that are not committed there, in uncommitted reviews: which files show, against what, and that
// threads, line reads and refreshes treat them as the project's own files.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, HUMAN } from './_world.js';
import { makeRepo, bindRepo, addSubmodule, initSubmodules, commitReference, gitDirSig, lines, localPlace } from './_git.js';
import { buildSnapshot } from '../src/snapshot.js';
import * as reviews from '../src/reviews.js';
import * as threads from '../src/threads.js';
import * as store from '../src/store.js';
import { handle } from '../src/mcp.js';

const FOO = 'libs/foo';
const BAR = 'libs/foo/deps/bar';
const UNREADABLE = 'git could not read the submodule';
const COMMIT_MISSING = 'a commit the reference names is not in the local copy of the submodule';
const TOO_LARGE = "the submodule's diff is over the size limit";

let w;
const cleanups = [];
afterEach(() => { w?.cleanup(); w = null; while (cleanups.length) cleanups.pop()(); });

const ok = (res) => { assert.equal(res.ok, true, JSON.stringify(res).slice(0, 400)); return res; };
const upstream = (files) => { const r = makeRepo(); cleanups.push(() => r.cleanup()); r.commit(files); return r; };
const at = (repo, rel) => bindRepo(path.join(repo.dir, rel), () => {});
const A = lines(20, 'a');
const editA = (n, text) => A.replace(`a${n}\n`, `${text}\n`);

/** The world with a linked worktree whose submodule libs/foo (holding libs/foo/deps/bar) is checked out and clean. */
async function submodule({ system } = {}) {
  w = await world(system ? { system } : {});
  const inner = upstream({ 'deep.c': lines(9, 'd') });
  const lib = upstream({ 'src/a.c': A, 'keep.c': 'k1\nk2\n', 'gone.c': 'g1\n' });
  addSubmodule(lib, inner, 'deps/bar');
  lib.commit({}, 'add inner');
  addSubmodule(w.repo, lib, FOO);
  w.repo.commit({}, 'add submodule');
  const wt = w.addWorktree();
  initSubmodules(wt);
  return { lib, wt, foo: at(wt, FOO), bar: at(wt, BAR) };
}
const open = async () => ok(await reviews.openReview({ project: 'app', worktree: 'feature', kind: 'uncommitted' }, HUMAN)).review.id;
const filesOf = async (id) => ok(await reviews.getReview(id)).files;
const diffOf = async (id) => ok(await reviews.diff(id, {})).files;
const rows = (files) => files.map((f) => [f.path, f.status, f.submodule, f.submoduleNote]);
const paths = (files) => files.map((f) => f.path);
const fileOf = (files, p) => files.find((f) => f.path === p);
const added = (f) => f.hunks.flatMap((h) => h.lines).filter((l) => l.t === 'add').map((l) => l.text);
const textAt = async (id, p, side, n) => ok(await reviews.fileLines(id, { path: p, side, start: n, end: n })).lines[0].text;
const annotate = async (id, anchor) => ok(await threads.annotate(id, HUMAN, { anchor, kind: 'comment', body: 'see libs/foo/keep.c#L2' })).thread;
const stored = (id, t) => store.read(id).threads.find((x) => x.id === t.id);
const FAILED = { status: 200, body: { exitCode: 128, stdout: '', stderr: Buffer.from('fatal: broken').toString('base64') } };
const DOWN = { status: 502, body: { error: 'down', code: 'SYSTEM_UNREACHABLE' } };
/** Answers every exec that names `repo`'s directory (its own reads, never the project's) with `answer`. */
const answerIn = (repo, answer) => { w.cc.state.execHook = (b) => (b.argv.includes(repo.dir) ? answer : null); };

for (const system of [undefined, 'docker']) {
  test(`edits in a submodule that did not move show as its changed files alone, and take part in the review (${system ?? 'local'})`, async () => {
    // Invariant: staged, unstaged, deleted and untracked files of a dirty submodule are listed under its path, without a
    // reference row, and read, count, take threads, viewed marks and citations like the project's own.
    const { wt, foo } = await submodule({ system });
    foo.write('src/a.c', editA(3, 'a3 edited'));
    foo.write('staged.c', 's1\n');
    foo.git('add', 'staged.c');
    foo.remove('gone.c');
    foo.write('src/new.c', 'n1\nn2\n');
    wt.write('z.txt', 'z\n');
    const id = await open();
    assert.deepEqual(rows(await filesOf(id)).sort(), [
      ['libs/foo/gone.c', 'deleted', FOO, null], ['libs/foo/src/a.c', 'modified', FOO, null], ['libs/foo/src/new.c', 'added', FOO, null],
      ['libs/foo/staged.c', 'added', FOO, null], ['z.txt', 'added', null, null],
    ]);
    const a = fileOf(await diffOf(id), 'libs/foo/src/a.c');
    assert.deepEqual([a.lineCount, added(a)], [{ old: 20, new: 20 }, ['a3 edited']]);
    assert.deepEqual([await textAt(id, 'libs/foo/src/a.c', 'old', 3), await textAt(id, 'libs/foo/src/a.c', 'new', 3)], ['a3', 'a3 edited']);
    assert.equal(await textAt(id, 'libs/foo/keep.c', 'old', 1), 'k1', 'an unchanged file of the submodule, at its recorded commit');

    const onLine = await annotate(id, { kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 });
    await annotate(id, { kind: 'lines', file: 'libs/foo/src/a.c', side: 'old', startLine: 3 });
    await annotate(id, { kind: 'file', file: 'libs/foo/src/new.c' });
    ok(await reviews.setFileViewed(id, { file: 'libs/foo/src/a.c', hunkIds: a.hunks.map((h) => h.id) }));
    const after = await filesOf(id);
    assert.deepEqual([fileOf(after, 'libs/foo/src/a.c').threads.open, fileOf(after, 'libs/foo/src/new.c').threads.open, fileOf(after, 'libs/foo/src/a.c').viewed], [2, 1, true]);
    const got = await handle({ tool: 'get_hunk', arguments: { review: id, file: 'libs/foo/src/a.c', line: 3 }, caller: { sessionId: 's-a', project: 'app' }, format: 'json' });
    assert.deepEqual(got.body.structured.hunks.map((h) => [h.id, h.verdict]), [[a.hunks[0].id, null]]);
    const listed = ok(await threads.listThreads(id, {})).threads.find((t) => t.id === onLine.id);
    assert.deepEqual(listed.messages[0].excerpts[0].lines, [{ n: 2, text: 'k2' }]);
  });
}

test('a moved and dirty submodule shows its reference row, then one entry per file from the recorded commit to the working tree', async () => {
  // Invariant: a committed and an uncommitted change to one file make one entry, and a file committed and then deleted again
  // is no change; with nothing left uncommitted inside, the same files show from the commit.
  const { foo } = await submodule();
  foo.commit({ 'src/a.c': editA(3, 'a3 committed'), 'brief.c': 'b\n' });
  foo.write('src/a.c', editA(3, 'a3 committed').replace('a18\n', 'a18 dirty\n'));
  foo.remove('brief.c');
  const id = await open();
  const files = await diffOf(id);
  assert.deepEqual(rows(files), [[FOO, 'modified', null, null], ['libs/foo/src/a.c', 'modified', FOO, null]]);
  assert.deepEqual(added(files[0]), [`Subproject commit ${foo.git('rev-parse', 'HEAD')}-dirty`]);
  assert.deepEqual([added(files[1]), files[1].lineCount], [['a3 committed', 'a18 dirty'], { old: 20, new: 20 }]);
  assert.equal(await textAt(id, 'libs/foo/src/a.c', 'old', 3), 'a3');
  assert.equal(await textAt(id, FOO, 'new', 1), added(files[0])[0]);
  foo.commit({}, 'all of it');
  const clean = await diffOf(id);
  assert.deepEqual([paths(clean), added(clean[0]), added(clean[1])], [paths(files), [`Subproject commit ${foo.git('rev-parse', 'HEAD')}`], added(files[1])]);
});

test('a submodule added or removed in the working tree lists every file as added or deleted', async () => {
  // Invariant: the side without the submodule is empty; an added one is read from its working tree, a removed one from its store.
  const { wt } = await submodule();
  const plain = upstream({ 'p.c': 'p1\n' });
  wt.git('rm', '-q', '-f', FOO);
  addSubmodule(wt, plain, 'extra').write('p.c', 'p1\np2\n');
  const id = await open();
  const files = await diffOf(id);
  const inside = (dir) => files.filter((f) => f.path === dir || f.path.startsWith(`${dir}/`)).map((f) => [f.path, f.status, f.submoduleNote]);
  assert.deepEqual(inside('extra'), [['extra', 'added', null], ['extra/p.c', 'added', null]]);
  assert.deepEqual(added(fileOf(files, 'extra/p.c')), ['p1', 'p2']);
  assert.deepEqual(inside('libs/foo/src'), [['libs/foo/src/a.c', 'deleted', null]]);
  assert.equal(await textAt(id, 'libs/foo/src/a.c', 'old', 3), 'a3');
});

test('edits in a submodule of a submodule show under the full path, whether or not either moved', async () => {
  // Invariant: the expansion applies at every level: each file is diffed, read and prefetched in the innermost submodule, and
  // only references that moved have a row.
  const { foo, bar } = await submodule();
  bar.write('deep.c', lines(9, 'd').replace('d4\n', 'd4 edited\n'));
  bar.write('n.c', 'n1\n');
  const id = await open();
  assert.deepEqual(rows(await filesOf(id)), [[`${BAR}/deep.c`, 'modified', BAR, null], [`${BAR}/n.c`, 'added', BAR, null]]);
  const t = await annotate(id, { kind: 'lines', file: `${BAR}/deep.c`, side: 'new', startLine: 4 });
  bar.write('deep.c', `top\n${lines(9, 'd').replace('d4\n', 'd4 edited\n')}`);
  const [deep] = await diffOf(id);
  assert.deepEqual([deep.lineCount, stored(id, t).anchor.startLine], [{ old: 9, new: 10 }, 5]);
  assert.deepEqual([await textAt(id, `${BAR}/deep.c`, 'old', 4), await textAt(id, `${BAR}/deep.c`, 'new', 5)], ['d4', 'd4 edited']);

  bar.commit({}, 'inner');
  bar.write('n.c', 'n1\nn2\n');
  assert.deepEqual(paths(await filesOf(id)), [BAR, `${BAR}/deep.c`, `${BAR}/n.c`]);
  foo.commit({}, 'outer');
  assert.deepEqual(paths(await filesOf(id)), [FOO, BAR, `${BAR}/deep.c`, `${BAR}/n.c`]);
});

test('a thread inside a submodule follows its line, stays while the submodule cannot be read, and goes when its file is reverted', async (t) => {
  // Invariant: "cannot be read" is never taken for "the lines are gone", which deletes a thread of an uncommitted review for good.
  t.mock.method(console, 'warn', () => {});
  const { wt, foo } = await submodule();
  foo.write('src/a.c', editA(3, 'a3 edited'));
  foo.write('src/new.c', 'n1\n');
  const id = await open();
  const line = await annotate(id, { kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 });
  const file = await annotate(id, { kind: 'file', file: 'libs/foo/src/new.c' });
  foo.write('src/a.c', `top\n${editA(3, 'a3 edited')}`);
  await filesOf(id);
  assert.equal(stored(id, line).anchor.startLine, 4);

  const before = store.read(id);
  answerIn(foo, FAILED);
  assert.deepEqual(rows(await filesOf(id)), [[FOO, 'modified', null, UNREADABLE]]);
  assert.deepEqual(store.read(id).threads, before.threads);
  w.cc.state.execHook = null;
  foo.write('src/a.c', `top\ntop\n${editA(3, 'a3 edited')}`);
  await filesOf(id);
  assert.equal(stored(id, line).anchor.startLine, 5);

  const elsewhere = 'b'.repeat(40);
  commitReference(wt, FOO, elsewhere);
  assert.deepEqual(rows(await filesOf(id)), [[FOO, 'modified', null, COMMIT_MISSING]], 'the recorded commit is nowhere');
  assert.deepEqual(store.read(id).threads.map((x) => x.id), [line.id, file.id]);
  wt.git('reset', '-q', '--mixed', 'HEAD~1');

  foo.write('src/a.c', A);
  assert.deepEqual(paths(await filesOf(id)), ['libs/foo/src/new.c']);
  assert.deepEqual(store.read(id).threads.map((x) => x.id), [file.id]);
});

test('while a submodule cannot be read, a thread on a missing file beside it goes and one inside it stays', async (t) => {
  // Invariant: threads are spared by the submodule's path as a directory, so a sibling whose name starts the same is not.
  t.mock.method(console, 'warn', () => {});
  const { wt, foo } = await submodule();
  const beside = ['libs/foo2/x', 'libs/football.c'];
  foo.write('src/new.c', 'n1\n');
  for (const file of beside) wt.write(file, 'x1\n');
  const id = await open();
  const inside = await annotate(id, { kind: 'lines', file: 'libs/foo/src/new.c', side: 'new', startLine: 1 });
  for (const file of beside) for (const anchor of [{ kind: 'file', file }, { kind: 'lines', file, side: 'new', startLine: 1 }]) await annotate(id, anchor);
  for (const file of beside) wt.remove(file);
  answerIn(foo, FAILED);
  assert.deepEqual(rows(await filesOf(id)), [[FOO, 'modified', null, UNREADABLE]]);
  assert.deepEqual(store.read(id).threads.map((x) => x.id), [inside.id]);
});

test('a refresh makes a new round only when content in the submodule or the project changed', async () => {
  // Invariant: the fingerprint covers what a submodule's files contain, not when they were touched or what is staged there.
  const { wt, foo, bar } = await submodule();
  foo.write('src/a.c', editA(3, 'a3 edited'));
  const id = await open();
  const refresh = async () => { const r = ok(await reviews.refreshReview(id, HUMAN)); return [r.unchanged, r.round]; };
  assert.deepEqual(await refresh(), [true, 1]);
  const future = new Date(Date.now() + 5000);
  for (const p of ['src/a.c', 'keep.c']) fs.utimesSync(path.join(foo.dir, p), future, future);
  foo.git('add', 'src/a.c');
  assert.deepEqual(await refresh(), [true, 1]);
  foo.write('src/a.c', editA(3, 'a3 again'));
  assert.deepEqual(await refresh(), [false, 2]);
  bar.write('u.c', 'u\n');
  assert.deepEqual(await refresh(), [false, 3]);
  wt.write('a.js', 'project\n');
  assert.deepEqual(await refresh(), [false, 4]);
  assert.deepEqual(await refresh(), [true, 4]);
});

test('a System that does not answer for the submodule refuses the read and the refresh, and changes nothing', async () => {
  // Invariant: "could not ask" is not "no contents": no thread moves or goes, no round is made.
  const { foo } = await submodule();
  foo.write('src/a.c', editA(3, 'a3 edited'));
  const id = await open();
  await annotate(id, { kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 });
  const before = store.read(id);
  answerIn(foo, DOWN);
  assert.equal(ok(await reviews.getReview(id)).review.snapshotError, 'SYSTEM_UNREACHABLE');
  assert.equal((await reviews.refreshReview(id, HUMAN)).code, 'SYSTEM_UNREACHABLE');
  assert.deepEqual(store.read(id), before);
  w.cc.state.execHook = null;
  assert.deepEqual(paths(await filesOf(id)), ['libs/foo/src/a.c']);
});

test('no git setting hides a submodule that only has untracked files', async () => {
  // Invariant: which submodules count as dirty does not depend on the user's or the repository's configuration.
  const { wt, foo } = await submodule();
  foo.write('u.c', 'u\n');
  const read = async () => paths((await buildSnapshot({ kind: 'uncommitted', checkout: localPlace(wt.dir) })).files);
  for (const [repo, key, value] of [[wt, 'status.showUntrackedFiles', 'no'], [foo, 'status.showUntrackedFiles', 'no'], [wt, 'diff.ignoreSubmodules', 'all'], [wt, `submodule.${FOO}.ignore`, 'all']]) {
    repo.git('config', key, value);
    assert.deepEqual(await read(), ['libs/foo/u.c'], key);
    repo.git('config', '--unset', key);
  }
});

test('a dirty submodule over the size limit becomes a note, with nothing left in TMPDIR', async () => {
  // Invariant: the limit applies to each working-tree diff by itself, and its private index is removed on that path too.
  const { wt, foo } = await submodule();
  foo.write('keep.c', lines(2000, 'big '));
  wt.write('z.txt', 'z\n');
  const tmp = fs.mkdtempSync(path.join(path.dirname(w.repo.dir), 'tmp-'));
  w.cc.state.execEnv = { TMPDIR: tmp };
  const { files } = await buildSnapshot({ kind: 'uncommitted', checkout: localPlace(wt.dir), limits: { maxDiffBytes: 4000 } });
  assert.deepEqual(files.map((f) => [f.path, f.submoduleNote]), [[FOO, TOO_LARGE], ['z.txt', undefined]]);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a dirty partial-clone submodule is read without fetching what it lacks', async () => {
  // Invariant: a working-tree diff that needs an absent object gives the note; it never fetches one into the store.
  w = await world();
  const lib = upstream({ 'src/a.c': A });
  const old = lib.git('rev-parse', 'HEAD');
  lib.commit({ 'src/a.c': editA(3, 'a3 edited') });
  lib.git('config', 'uploadpack.allowFilter', 'true');
  const dir = path.join(w.repo.dir, FOO);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  w.repo.git('-c', 'protocol.file.allow=always', 'clone', '-q', '--filter=blob:none', `file://${lib.dir}`, dir);
  const foo = at(w.repo, FOO);
  foo.git('config', 'protocol.file.allow', 'always');
  commitReference(w.repo, FOO, old);
  foo.write('u.c', 'u\n');
  const before = gitDirSig(dir);
  const { files } = await buildSnapshot({ kind: 'uncommitted', checkout: localPlace(w.repo.dir) });
  assert.deepEqual(files.map((f) => [f.path, f.submoduleNote]), [[FOO, UNREADABLE]]);
  assert.deepEqual(gitDirSig(dir), before);
});

test('a submodule git cannot run in fails the read with git\'s error and leaves the threads', async () => {
  // Invariant: the project's own diff fails then, so nothing is known about the submodule's lines and no thread is deleted.
  const { foo } = await submodule();
  foo.write('src/a.c', editA(3, 'a3 edited'));
  const id = await open();
  await annotate(id, { kind: 'lines', file: 'libs/foo/src/a.c', side: 'new', startLine: 3 });
  const before = store.read(id);
  const index = path.join(foo.git('rev-parse', '--absolute-git-dir'), 'index');
  const good = fs.readFileSync(index);
  fs.writeFileSync(index, 'damaged');
  await assert.rejects(reviews.getReview(id), /index file smaller than expected/);
  assert.deepEqual(store.read(id), before);
  fs.writeFileSync(index, good);
  assert.deepEqual(paths(await filesOf(id)), ['libs/foo/src/a.c']);
});
