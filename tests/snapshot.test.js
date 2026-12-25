import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo, git, lines, gitDirSig, localPlace } from './_git.js';
import { fakeCc } from './_fakeCc.js';
import { resolveTarget, buildSnapshot } from '../src/snapshot.js';
import { parseDiff } from '../src/diff.js';
import { attempt } from '../src/refusals.js';
import { statusOf, commitLog, removeTemp, sizes, objectsExist, DIFF_FLAGS, ARGV_BUDGET, MAX_UNLISTED_RESTAGE } from '../src/git.js';

let cc;
before(async () => { cc = await fakeCc(); });
after(() => cc.close());
const repos = [];
afterEach(() => {
  while (repos.length) repos.pop().cleanup();
  cc.state.execCalls = [];
  cc.state.execHook = null;
  cc.state.execEnv = {};
});
const repo = () => { const r = makeRepo(); repos.push(r); return r; };
const snapOf = async (r, kind, target, limits) => {
  const at = localPlace(r.dir);
  if (kind === 'uncommitted') {
    const snap = await buildSnapshot({ kind, checkout: at, limits });
    return { shas: { baseSha: snap.baseSha, headSha: snap.headSha }, snap };
  }
  const shas = await resolveTarget(at, kind, target);
  return { shas, snap: await buildSnapshot({ kind, repo: at, checkout: at, ...shas, limits }) };
};
/** Exec bodies of the two uncommitted-snapshot scripts. */
const isScan = (b) => b.argv[0] === 'sh' && b.argv[2].includes('mkdir -m 700');
const isFinish = (b) => b.argv[0] === 'sh' && b.argv[2].includes('alt=$3');
/** Exec bodies whose sh script contains `marker`. */
const scriptCalls = (marker) => cc.state.execCalls.filter((b) => b.argv[0] === 'sh' && b.argv[2].includes(marker));
/** A fresh dir the fake cc's commands use as TMPDIR, so private index dirs can be counted. */
const pinTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tmp-'));
  repos.push({ cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) });
  cc.state.execEnv = { TMPDIR: dir };
  return dir;
};
const paths = (snap) => snap.files.map((f) => f.path).sort();

test('range with a branch base excludes commits the base gained after the fork', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.branch('feat');
  r.commit({ 'feat.txt': 'f\n' });
  r.checkout('main');
  r.commit({ 'main-later.txt': 'm\n' });
  r.checkout('feat');
  const { snap } = await snapOf(r, 'range', { base: 'main' });
  assert.deepEqual(paths(snap), ['feat.txt']);
});

test('range with a sha base is fixed at that sha', async () => {
  const r = repo();
  const c1 = r.commit({ 'a.txt': 'a\n' });
  r.commit({ 'b.txt': 'b\n' });
  r.commit({ 'c.txt': 'c\n' });
  const { snap, shas } = await snapOf(r, 'range', { base: c1 });
  assert.equal(shas.baseSha, c1);
  assert.deepEqual(paths(snap), ['b.txt', 'c.txt']);
});

test('after merging an advanced base into the branch, the range shows only the branch\'s own work', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.branch('feat');
  r.commit({ 'feat.txt': 'f\n' });
  r.checkout('main');
  r.commit({ 'main-later.txt': 'm\n' });
  r.checkout('feat');
  r.git('merge', '-q', '--no-edit', 'main');
  const { snap } = await snapOf(r, 'range', { base: 'main' });
  assert.deepEqual(paths(snap), ['feat.txt']);
});

test('range without a common ancestor refuses NO_COMMON_ANCESTOR; an unknown base REF_UNKNOWN', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.git('checkout', '-q', '--orphan', 'other');
  r.commit({ 'o.txt': 'o\n' });
  assert.equal((await attempt(() => resolveTarget(localPlace(r.dir), 'range', { base: 'main' }))).code, 'NO_COMMON_ANCESTOR');
  assert.equal((await attempt(() => resolveTarget(localPlace(r.dir), 'range', { base: 'nope' }))).code, 'REF_UNKNOWN');
});

test('commit kind shows exactly that commit, and a root commit works', async () => {
  const r = repo();
  const root = r.commit({ 'a.txt': 'a\n' });
  r.commit({ 'b.txt': 'b\n' });
  assert.deepEqual(paths((await snapOf(r, 'commit', { sha: root })).snap), ['a.txt']);
  assert.deepEqual(paths((await snapOf(r, 'commit', {})).snap), ['b.txt']);
});

test('range or commit on a repo with no commits refuses UNBORN_HEAD', async () => {
  const r = repo();
  assert.equal((await attempt(() => resolveTarget(localPlace(r.dir), 'commit', {}))).code, 'UNBORN_HEAD');
  assert.equal((await attempt(() => resolveTarget(localPlace(r.dir), 'range', { base: 'main' }))).code, 'UNBORN_HEAD');
});

test('uncommitted includes staged, unstaged and untracked files and excludes ignored ones', async () => {
  const r = repo();
  r.commit({ 'tracked.txt': 'one\n', '.gitignore': 'ignored.txt\n' });
  r.write('tracked.txt', 'two\n');
  r.write('staged.txt', 's\n');
  r.git('add', 'staged.txt');
  r.write('untracked.txt', 'u\n');
  r.write('ignored.txt', 'i\n');
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(paths(snap), ['staged.txt', 'tracked.txt', 'untracked.txt']);
  assert.equal(snap.files.find((f) => f.path === 'untracked.txt').status, 'added');
});

test('uncommitted works on an unborn HEAD', async () => {
  const r = repo();
  r.write('x.txt', 'x\n');
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(paths(snap), ['x.txt']);
});

// Stat-dirty the file so that a plain `git diff HEAD` would rewrite the index.
async function assertIndexUntouched(r, checkout) {
  const real = path.resolve(checkout, git(checkout, 'rev-parse', '--git-path', 'index'));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(checkout, 'a.txt'), future, future);
  const before = fs.readFileSync(real);
  const mtime = fs.statSync(real).mtimeMs;
  const at = localPlace(checkout);
  const snap = await buildSnapshot({ kind: 'uncommitted', checkout: at });
  await Promise.all([statusOf(at), snap.lines('new', 'a.txt')]);
  assert.ok(before.equals(fs.readFileSync(real)));
  assert.equal(fs.statSync(real).mtimeMs, mtime);
}

test('an uncommitted snapshot leaves the main checkout\'s .git/index byte-identical', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  await assertIndexUntouched(r, r.dir);
});

test('an uncommitted snapshot leaves a linked worktree\'s index (under the common git dir) byte-identical', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const wt = r.worktreeAdd(path.join(path.dirname(r.dir), 'wt'), 'wt-branch');
  await assertIndexUntouched(r, fs.realpathSync(wt));
});

test('the private index copy carries the original\'s exact mtime, so git\'s racy-timestamp decisions are the original\'s own', async () => {
  const r = repo();
  const file = path.join(r.dir, 'a.txt');
  fs.writeFileSync(file, 'a\n');
  const older = new Date(Date.now() - 120000);
  fs.utimesSync(file, older, older);
  r.commit({});
  // Entries older than the index and unchanged on disk: the scan's diff has nothing to refresh, so it leaves the copy as made.
  const real = path.join(r.dir, '.git', 'index');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(real, old, old);
  let copy = null;
  cc.state.execHook = (b) => {
    if (isFinish(b)) copy = fs.statSync(path.join(b.argv[5], 'index'), { bigint: true }).mtimeNs;
    return null;
  };
  await snapOf(r, 'uncommitted');
  assert.equal(copy, fs.statSync(real, { bigint: true }).mtimeNs);
});

test('the private dir is removed from the target\'s TMPDIR after a snapshot, and after its finishing call is refused', async (t) => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.write('a.txt', 'b\n');
  const tmp = pinTmp();
  const seen = [];
  cc.state.execHook = (b) => { if (isFinish(b)) seen.push(b.argv[5]); return null; };
  assert.deepEqual(paths((await snapOf(r, 'uncommitted')).snap), ['a.txt']);
  assert.deepEqual(fs.readdirSync(tmp), []);
  cc.state.execHook = (b) => {
    if (!isFinish(b)) return null;
    seen.push(b.argv[5]);
    return { status: 502, body: { error: 'provider died', code: 'SYSTEM_UNREACHABLE' } };
  };
  assert.equal((await attempt(() => snapOf(r, 'uncommitted'))).code, 'SYSTEM_UNREACHABLE');
  assert.ok(seen.length === 2 && seen.every((p) => p.startsWith(tmp + '/cr-index-')), 'the dirs were made under the pinned TMPDIR');
  assert.deepEqual(fs.readdirSync(tmp), [], 'removed after the refused finish');
  t.mock.method(console, 'warn', () => {});
});

test('a finishing call the system refuses, whose cleanup is refused too, warns naming the leaked dir', async (t) => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const tmp = pinTmp();
  cc.state.execHook = (b) => (isFinish(b) || b.argv[0] === 'rm' ? { status: 502, body: { error: 'provider died', code: 'SYSTEM_UNREACHABLE' } } : null);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal((await attempt(() => snapOf(r, 'uncommitted'))).code, 'SYSTEM_UNREACHABLE');
  const [leaked] = fs.readdirSync(tmp);
  assert.match(leaked, /^cr-index-[0-9a-f]{24}$/);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(warn.mock.calls[0].arguments[0].includes(path.join(tmp, leaked)));
});

test('a scan whose exec fails (EXEC_TIMEOUT) is followed by a removal of its private dir by id', async (t) => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  pinTmp();
  let id = null;
  cc.state.execHook = (b) => {
    if (!isScan(b)) return null;
    id = b.argv[5];
    return { status: 504, body: { error: 'slow', code: 'EXEC_TIMEOUT' } };
  };
  t.mock.method(console, 'warn', () => {});
  assert.equal((await attempt(() => snapOf(r, 'uncommitted'))).code, 'GIT_TIMEOUT');
  assert.match(id, /^[0-9a-f]{24}$/);
  const removal = cc.state.execCalls.filter((b) => b.argv[0] === 'sh' && b.argv[2].includes('rm -rf -- "$t/cr-index-$2"'));
  assert.deepEqual(removal.map((b) => b.argv[5]), [id]);
  assert.equal(cc.state.execCalls.filter(isFinish).length, 0);
});

test('a scan exiting with sh\'s own exit 2 is a loud Error, never CHECKOUT_GONE; a missing checkout is CHECKOUT_GONE', async (t) => {
  // Invariant: only the scripts' own path-missing code means the checkout is gone; dash's exit 2 (syntax or arithmetic error) is a plain Error.
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  t.mock.method(console, 'warn', () => {});
  cc.state.execHook = (b) => (isScan(b) ? { status: 200, body: { exitCode: 2, stdout: '', stderr: Buffer.from('sh: 9: arithmetic expression: expecting primary').toString('base64') } } : null);
  await assert.rejects(snapOf(r, 'uncommitted'), (e) => !e.code && /arithmetic expression/.test(e.message));
  cc.state.execHook = null;
  const gone = await attempt(() => buildSnapshot({ kind: 'uncommitted', checkout: localPlace(`${r.dir}-gone`) }));
  assert.equal(gone.code, 'CHECKOUT_GONE');
  assert.equal(cc.state.execCalls.filter(isFinish).length, 0);
});

test('teardown refuses to remove a path not named cr-index-*, without running anything', async () => {
  const r = repo();
  for (const bad of [r.dir, '/tmp', 'cr-index-rel', '/tmp/cr-index-x/../y', '/tmp/not-cr-index-x', '/tmp/cr-index-', '/tmp/cr-index-x/..', '/tmp/cr-index-a/../cr-index-b']) {
    await assert.rejects(removeTemp(localPlace(r.dir), bad), /refusing to remove/, bad);
  }
  assert.equal(cc.state.execCalls.length, 0);
});

test('an uncommitted snapshot of a repo with no index file leaves none behind and sees staged-nothing', async () => {
  const r = repo();
  r.write('x.txt', 'x\n');
  const idx = path.join(r.dir, '.git', 'index');
  assert.equal(fs.existsSync(idx), false);
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(paths(snap), ['x.txt']);
  assert.equal(fs.existsSync(idx), false);
});

test('concurrent uncommitted snapshots each get their own private index', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.write('u.txt', 'u\n');
  const results = await Promise.all(Array.from({ length: 6 }, () => snapOf(r, 'uncommitted', {})));
  for (const { snap } of results) assert.deepEqual(paths(snap), ['u.txt']);
});

test('lines() reads both sides, taking a renamed file\'s old side from oldPath', async () => {
  const r = repo();
  const body = lines(30);
  r.commit({ 'old.txt': body });
  r.branch('feat');
  r.git('mv', 'old.txt', 'new.txt');
  r.write('new.txt', body.replace('l5\n', 'CHANGED\n'));
  r.commit({});
  const { snap } = await snapOf(r, 'range', { base: 'main' });
  const f = snap.files[0];
  assert.equal(f.status, 'renamed');
  assert.equal((await snap.lines('old', f.path))[4], 'l5');
  assert.equal((await snap.lines('new', f.path))[4], 'CHANGED');
  assert.equal(await snap.lines('new', 'missing.txt'), null);
});

test('uncommitted new side is read from the working tree; a symlink escaping the checkout is refused', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const outside = path.join(path.dirname(r.dir), 'outside.txt'); // in the repo's own temp dir
  fs.writeFileSync(outside, 'secret\n');
  fs.symlinkSync(outside, path.join(r.dir, 'link.txt'));
  r.write('a.txt', 'live\n');
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(await snap.lines('new', 'a.txt'), ['live']);
  assert.equal(await snap.lines('new', 'link.txt'), null);
});

test('refs that look like options are refused BAD_REF', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  for (const bad of ['--output=x', '-x', 'a b', '']) {
    assert.equal((await attempt(() => resolveTarget(localPlace(r.dir), 'range', { base: bad }))).code, 'BAD_REF', bad);
  }
  assert.equal((await attempt(() => resolveTarget(localPlace(r.dir), 'commit', { sha: '--output=x' }))).code, 'BAD_REF');
});

test('statusOf reports dirty for uncommitted and untracked changes', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  assert.equal((await statusOf(localPlace(r.dir))).dirty, false);
  r.write('new.txt', 'n\n');
  assert.equal((await statusOf(localPlace(r.dir))).dirty, true);
});

test('untracked files over the size or count cap are listed tooLarge with a file-level hunk', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.write('big.txt', 'x'.repeat(50));
  r.write('s1.txt', '1\n');
  r.write('s2.txt', '2\n');
  const { snap } = await snapOf(r, 'uncommitted', {}, { maxFileBytes: 10, maxUntracked: 2 });
  const by = Object.fromEntries(snap.files.map((f) => [f.path, f]));
  assert.equal(by['big.txt'].tooLarge, true);
  assert.equal(by['big.txt'].hunks[0].kind, 'file');
  assert.equal(by['s2.txt'].tooLarge, true, 'the file past the count cap');
  assert.equal(by['s1.txt'].tooLarge, undefined);
});

test('a diff above the buffer limit refuses DIFF_TOO_LARGE', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.commit({ 'b.txt': lines(200) });
  const shas = await resolveTarget(localPlace(r.dir), 'commit', {});
  const res = await attempt(() => buildSnapshot({ kind: 'commit', repo: localPlace(r.dir), checkout: localPlace(r.dir), ...shas, limits: { maxDiffBytes: 100 } }));
  assert.equal(res.code, 'DIFF_TOO_LARGE');
});

test('a pinned sha that no longer exists refuses SNAPSHOT_GONE naming it, from one object check for both shas', async () => {
  const r = repo();
  const sha = r.commit({ 'a.txt': 'a\n' });
  const at = localPlace(r.dir);
  const res = await attempt(() => buildSnapshot({ kind: 'commit', repo: at, checkout: at, baseSha: sha, headSha: 'b'.repeat(40) }));
  assert.equal(res.code, 'SNAPSHOT_GONE');
  assert.match(res.reason, /bbbbbbbb/);
  assert.equal(scriptCalls('cat-file -e').length, 1);
  assert.equal(await objectsExist(at, [sha, sha]), null);
  assert.equal(await objectsExist(at, ['c'.repeat(40), sha, 'd'.repeat(40)]), 'c'.repeat(40), 'the first missing one');
});

test('sizes reports lstat sizes in argument order: a symlink its own size, a vanished path null, a newline in a name kept apart', async () => {
  const r = repo();
  r.write('big.txt', 'x'.repeat(1000));
  r.write('a\nb.txt', 'abc');
  fs.symlinkSync('big.txt', path.join(r.dir, 'link.txt'));
  assert.deepEqual(await sizes(localPlace(r.dir), ['link.txt', 'big.txt', 'gone.txt', 'a\nb.txt', '-dash']), [7, 1000, null, 3, null]);
  assert.deepEqual(await sizes(localPlace(r.dir), []), []);
});

test('untracked files are chunked by summed size: a chunk closes before it passes a third of the buffer limit', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const names = ['s1.txt', 's2.txt', 's3.txt', 's4.txt', 's5.txt'];
  for (const n of names) r.write(n, `${'x'.repeat(399)}\n`); // 400 bytes each
  // Budget 3000 / 3 = 1000 bytes: two 400-byte files fit (800) and are diffed in the finishing call; the third would
  // not (1200), so it and every later one go to the batched untracked diff, chunked by the same budget.
  const { snap } = await snapOf(r, 'uncommitted', {}, { maxDiffBytes: 3000 });
  const [finish] = cc.state.execCalls.filter(isFinish);
  assert.deepEqual(finish.argv.slice(16), names, 'every untracked path went to the finishing call');
  const chunks = scriptCalls('--no-index').filter((b) => !isFinish(b)).map((b) => b.argv.slice(5));
  assert.deepEqual(chunks, [['s3.txt', 's4.txt'], ['s5.txt']]);
  assert.deepEqual(snap.files.map((f) => [f.path, f.additions]), names.map((n) => [n, 1]));
});

test('250 untracked files cost two exec calls in all, and parse the same as one diff per file', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const names = Array.from({ length: 250 }, (_, i) => `u${String(i).padStart(3, '0')}.txt`);
  for (const n of names) r.write(n, `${n}\n`);
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(cc.state.execCalls.map((b) => (isScan(b) ? 'scan' : isFinish(b) ? 'finish' : b.argv.slice(0, 3).join(' '))), ['scan', 'finish']);
  const perFile = names.map((n) => {
    try { return execFileSync('git', ['-C', r.dir, ...DIFF_FLAGS, '--no-index', '--', '/dev/null', n], { encoding: 'utf8' }); } catch (e) { return e.stdout; }
  }).join('');
  assert.deepEqual(snap.files, parseDiff(perFile));
});

test('a prefetched file over the size cap is never copied whole into the private dir, on either side, and lines() still returns all of it', async () => {
  // Invariant: the finishing call writes at most cap + 1 bytes of a prefetched file to the target's disk; over the cap it is read lazily.
  const r = repo();
  const body = lines(20000, 'long-line-');
  r.commit({ 'big.txt': body });
  r.write('big.txt', `${body}more\n`);
  const tmp = pinTmp();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bin-'));
  repos.push({ cleanup: () => fs.rmSync(bin, { recursive: true, force: true }) });
  const real = execFileSync('sh', ['-c', 'command -v wc'], { encoding: 'utf8' }).trim();
  const log = path.join(bin, 'sizes');
  // Every size the scripts measure, the copy of a prefetched file among them.
  fs.writeFileSync(path.join(bin, 'wc'), `#!/bin/sh\nn=$('${real}' "$@") || exit\necho "$n" >> '${log}'\necho "$n"\n`, { mode: 0o755 });
  cc.state.execEnv = { TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` };
  const snap = await buildSnapshot({
    kind: 'uncommitted', checkout: localPlace(r.dir), limits: { maxFileBytes: 1000 },
    prefetch: [{ side: 'old', file: 'big.txt' }, { side: 'new', file: 'big.txt' }],
  });
  const measured = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number);
  assert.equal(Math.max(...measured), 1001, `measured ${measured}`);
  assert.deepEqual([(await snap.lines('old', 'big.txt')).length, (await snap.lines('new', 'big.txt')).length], [20000, 20001]);
});

test('commitLog lists newest first and flags merge commits', async () => {
  const r = repo();
  const c1 = r.commit({ 'a.txt': 'a\n' });
  r.branch('feat');
  r.commit({ 'f.txt': 'f\n' }, 'feat work');
  r.checkout('main');
  r.commit({ 'm.txt': 'm\n' });
  r.git('merge', '-q', '--no-ff', '--no-edit', 'feat');
  const log = await commitLog(localPlace(r.dir), { range: `${c1}..HEAD` });
  assert.equal(log[0].merge, true);
  assert.equal(log.length, 3);
  assert.ok(log.slice(1).every((c) => !c.merge));
  assert.match(log[0].sha, /^[0-9a-f]{40}$/);
});

// Names, sizes and mtimes of everything under .git, to prove git wrote nothing there.
test('in a repo with core.fsmonitor=true, statusOf and range and uncommitted snapshots leave .git untouched (no daemon files)', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.branch('feat');
  r.commit({ 'b.txt': 'b\n' });
  r.write('u.txt', 'u\n');
  r.git('config', 'core.fsmonitor', 'true');
  // Stat-dirty a tracked file into the future, so any index refresh that is allowed to write always has something to
  // write, whatever the racy-timestamp state of the index: the outcome no longer depends on timing.
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(r.dir, 'a.txt'), future, future);
  const before = gitDirSig(r.dir);
  try {
    await statusOf(localPlace(r.dir));
    await snapOf(r, 'range', { base: 'main' });
    await snapOf(r, 'uncommitted', {});
    assert.deepEqual(gitDirSig(r.dir), before);
  } finally {
    try { r.git('-c', 'core.fsmonitor=false', 'fsmonitor--daemon', 'stop'); } catch { /* none was started */ }
  }
});

test('uncommitted: a file removed from the index but unchanged on disk has no entry', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n', 'keep.txt': 'k\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(paths(snap), []);
});

test('uncommitted: a file removed from the index and edited on disk has one "modified" entry against HEAD', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'one\ntwo\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  r.write('a.txt', 'one\nTWO\n');
  const before = gitDirSig(r.dir);
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(gitDirSig(r.dir), before, 'neither the index nor the object store of the real .git was written');
  assert.equal(snap.files.length, 1);
  assert.equal(snap.files[0].status, 'modified');
  assert.deepEqual(snap.files[0].hunks[0].lines.filter((l) => l.t !== 'ctx').map((l) => l.text), ['two', 'TWO']);
});

test('uncommitted: a path removed with rm --cached and now ignored is compared with what is on disk; a git rm path stays deleted', async () => {
  // Invariant: a path HEAD has and the index lacks is restaged when it is on disk, listed as untracked or not.
  const r = repo();
  r.commit({ 'edited.txt': 'one\n', 'same.txt': 's\n', 'removed.txt': 'r\n' });
  r.commit({ '.gitignore': 'edited.txt\nsame.txt\n' });
  r.git('rm', '--cached', '-q', 'edited.txt', 'same.txt');
  r.git('rm', '-q', 'removed.txt');
  r.write('edited.txt', 'two\n');
  const before = gitDirSig(r.dir);
  const { snap } = await snapOf(r, 'uncommitted');
  assert.deepEqual(snap.files.map((f) => [f.path, f.status]).sort(), [['edited.txt', 'modified'], ['removed.txt', 'deleted']]);
  assert.equal(cc.state.execCalls.length, 2);
  assert.deepEqual(gitDirSig(r.dir), before);
});

for (const ignored of [false, true]) {
  test(`uncommitted: a deleted path that something else now stands at stays deleted, ${ignored ? 'the replacement ignored' : 'the replacement not ignored'}`, async () => {
    // Invariant: only a file or symlink reached through real directories of this checkout is restaged: not a directory,
    // nothing behind a symlinked parent (which is never read), nothing inside a submodule; a type change keeps both entries.
    const big = 'x'.repeat(50) + '\n';
    const entries = async (r) => (await snapOf(r, 'uncommitted', {}, { maxFileBytes: 10 })).snap.files
      .map((f) => [f.path, f.status, Boolean(f.tooLarge)]).sort();
    const exclude = (r, p) => { if (ignored) fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), `${p}\n`); };

    const dir = repo();
    dir.commit({ 'x': 'one\n' });
    dir.remove('x');
    dir.write('x/inner', 'i\n');
    exclude(dir, 'x');
    assert.deepEqual(await entries(dir), [['x', 'deleted', false], ...(ignored ? [] : [['x/inner', 'added', false]])]);

    const linked = repo();
    linked.commit({ 'd/f.txt': 'one\n' });
    const outside = path.join(path.dirname(linked.dir), 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'f.txt'), big);
    linked.remove('d');
    fs.symlinkSync('../outside', path.join(linked.dir, 'd'));
    exclude(linked, 'd');
    // The untracked link `d` itself is left aside: only what lies behind it is at stake.
    assert.deepEqual((await entries(linked)).filter(([p]) => p !== 'd'), [['d/f.txt', 'deleted', false]]);

    const module = repo();
    module.commit({ 's/a.txt': 'one\n' });
    module.git('rm', '-r', '-q', '--cached', 's');
    module.remove('s/a.txt');
    git(path.join(module.dir, 's'), 'init', '-q');
    fs.writeFileSync(path.join(module.dir, 's', 'a.txt'), big);
    git(path.join(module.dir, 's'), 'add', 'a.txt');
    git(path.join(module.dir, 's'), 'commit', '-q', '-m', 'sub');
    module.git('add', 's');
    exclude(module, 's');
    assert.deepEqual(await entries(module), [['s', 'added', false], ['s/a.txt', 'deleted', false]]);

    const typed = repo();
    fs.symlinkSync('nowhere', path.join(typed.dir, 't'));
    typed.commit({});
    typed.remove('t');
    typed.write('t', big);
    typed.git('add', 't');
    exclude(typed, 't');
    assert.deepEqual(await entries(typed), [['t', 'added', false], ['t', 'deleted', false]]);
  });
}

/** Writes a tree object from raw entries ([mode, name, sha]), skipping every check git makes on entry names. */
const rawTree = (r, entries) => execFileSync('git', ['-C', r.dir, 'hash-object', '-t', 'tree', '-w', '--literally', '--stdin'], {
  input: Buffer.concat(entries.map(([mode, name, sha]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, 'hex')]))),
  encoding: 'utf8',
}).trim();

test('uncommitted: a HEAD tree naming paths outside the checkout or inside its git dir reads none of them; they stay deleted', async () => {
  // Invariant: no restage candidate is read outside the checkout or inside its git dir (neither sized nor shown to a
  // filter): a `.`, `..`, `.git` or absolute path stays a plain deletion, whatever is on disk there.
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const parent = path.dirname(r.dir);
  fs.writeFileSync(path.join(parent, 'x'), 'OUTSIDE-SECRET\n');
  const absolute = path.join(parent, 'abs');
  fs.writeFileSync(absolute, 'ABSOLUTE-SECRET\n');
  const blob = execFileSync('git', ['-C', r.dir, 'hash-object', '-w', '--stdin'], { input: 'old\n', encoding: 'utf8' }).trim();
  r.write('dot', 'DOT-SECRET\n'); // what `./dot` would reach, ignored so it has no entry of its own
  fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), '/dot\n');
  const own = r.git('ls-tree', 'HEAD').match(/blob ([0-9a-f]+)\ta\.txt/)[1];
  const tree = rawTree(r, [
    ['100644', absolute, blob],
    ['40000', '.', rawTree(r, [['100644', 'dot', blob]])],
    ['40000', '..', rawTree(r, [['100644', 'x', blob]])],
    ['40000', '.git', rawTree(r, [['100644', 'config', blob]])],
    ['100644', 'a.txt', own],
  ]);
  r.git('update-ref', 'HEAD', r.git('commit-tree', tree, '-m', 'crafted'));
  const seen = path.join(parent, 'filtered');
  r.git('config', 'filter.spy.clean', `tee -a '${seen}'`);
  fs.writeFileSync(path.join(r.dir, '.git', 'info', 'attributes'), '* filter=spy\n');
  for (const maxFileBytes of [3, 100000]) {
    const { snap } = await snapOf(r, 'uncommitted', {}, { maxFileBytes });
    assert.deepEqual(snap.files.map((f) => [f.path, f.status, Boolean(f.tooLarge)]).sort(),
      [['../x', 'deleted', false], ['./dot', 'deleted', false], ['.git/config', 'deleted', false], [absolute.slice(1), 'deleted', false]].sort(), `cap ${maxFileBytes}`);
  }
  const filtered = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '';
  assert.equal(/SECRET|repositoryformatversion/.test(filtered), false, filtered);
});

test('uncommitted: restaging hands a clean filter the path `git add` would, with no `./` before it', async () => {
  // Invariant: a restaged path is filtered under its own name (`%f`): a required filter that knows only that name still
  // accepts it, so an unchanged file has no entry.
  const r = repo();
  r.git('config', 'filter.named.clean', 'case %f in sub/f.txt) cat ;; *) exit 1 ;; esac');
  r.git('config', 'filter.named.required', 'true');
  r.commit({ '.gitattributes': 'sub/f.txt filter=named\n', 'sub/f.txt': 'same\n' });
  r.git('rm', '--cached', '-q', 'sub/f.txt');
  assert.deepEqual(paths((await snapOf(r, 'uncommitted')).snap), []);
});

const statuses = (snap, prefix) => snap.files.filter((f) => f.path.startsWith(prefix)).map((f) => f.status);

test('uncommitted: of many ignored rm --cached paths only MAX_UNLISTED_RESTAGE are restaged; the rest stay deleted', async (t) => {
  // Invariant: the paths restaged without being listed untracked are capped (each costs git processes), and a capped read says so.
  const r = repo();
  const names = Array.from({ length: MAX_UNLISTED_RESTAGE + 5 }, (_, i) => `big/${String(i).padStart(4, '0')}.txt`);
  r.commit(Object.fromEntries(names.map((n) => [n, 'one\n'])));
  r.git('rm', '-r', '-q', '--cached', 'big');
  fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), 'big/\n');
  for (const n of names) r.write(n, 'two\n');
  const warn = t.mock.method(console, 'warn', () => {});
  const { snap } = await snapOf(r, 'uncommitted');
  assert.deepEqual(statuses(snap, 'big/'), [...Array(MAX_UNLISTED_RESTAGE).fill('modified'), ...Array(5).fill('deleted')]);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /\b5\b/);
});

test('uncommitted: the restage cap counts neither plain deletions nor paths listed untracked', async (t) => {
  // Invariant: only a path that is on disk and not listed untracked uses up the cap, so deletions never push one past it.
  const r = repo();
  const gone = ['a1', 'a2', 'a3'];
  const listed = ['l1', 'l2', 'l3'];
  const ignored = ['z1', 'z2', 'z3'];
  r.commit(Object.fromEntries([...gone, ...listed, ...ignored].map((n) => [n, 'one\n'])));
  for (const n of gone) r.remove(n);
  r.git('rm', '-q', '--cached', ...listed, ...ignored);
  fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), 'z*\n');
  for (const n of [...listed, ...ignored]) r.write(n, 'two\n');
  t.mock.method(console, 'warn', () => {});
  const { snap } = await snapOf(r, 'uncommitted', {}, { maxUnlistedRestage: 2 });
  assert.deepEqual(statuses(snap, 'a'), ['deleted', 'deleted', 'deleted']);
  assert.deepEqual(statuses(snap, 'l'), ['modified', 'modified', 'modified']);
  assert.deepEqual(statuses(snap, 'z'), ['modified', 'modified', 'deleted']);
});

test('uncommitted: past the argument budget the remaining restage candidates stay deleted, and the read succeeds', async () => {
  // Invariant: the paths handed to the finishing call to restage stay within ARGV_BUDGET; candidates past it are plain deletions.
  const r = repo();
  const many = Array.from({ length: 1100 }, (_, i) => `m/${String(i).padStart(4, '0')}-${'n'.repeat(240)}.txt`);
  r.commit(Object.fromEntries(['a-early', ...many, 'z-late'].map((n) => [n, 'one\n'])));
  r.git('rm', '-q', '--cached', 'a-early', 'z-late');
  fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), 'a-early\nz-late\n');
  r.write('a-early', 'two\n');
  r.write('z-late', 'two\n');
  r.remove('m');
  const { snap } = await snapOf(r, 'uncommitted');
  const [finish] = cc.state.execCalls.filter(isFinish);
  const restaged = finish.argv.slice(16);
  assert.ok(restaged.length > 0 && restaged.length < many.length + 2, `${restaged.length} candidates passed`);
  assert.ok(restaged.reduce((n, p) => n + Buffer.byteLength(p) + 1, 0) <= ARGV_BUDGET);
  assert.equal(snap.files.length, many.length + 2);
  assert.deepEqual(snap.files.filter((f) => f.status !== 'deleted').map((f) => [f.path, f.status]), [['a-early', 'modified']]);
});

test('uncommitted: a path appears once even when other files are deleted, added and untracked at the same time', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n', 'gone.txt': 'g\n', 'b.txt': 'b\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  r.remove('gone.txt');
  r.write('new.txt', 'n\n');
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(paths(snap), ['gone.txt', 'new.txt']);
});

test('restaging an untracked-then-edited path writes no object into the real object store, and the diff shows the working-tree content', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'one\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  r.write('a.txt', 'unique-working-tree-content\n');
  const before = gitDirSig(r.dir);
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(gitDirSig(r.dir), before);
  assert.ok(snap.files[0].hunks[0].lines.some((l) => l.text === 'unique-working-tree-content'));
});

test('uncommitted: a restaged path over the size cap is tooLarge with a file-level hunk, not a full diff', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'x'.repeat(50) + '\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  r.write('a.txt', 'y'.repeat(60) + '\n');
  const { snap } = await snapOf(r, 'uncommitted', {}, { maxFileBytes: 10 });
  assert.equal(snap.files.length, 1);
  assert.equal(snap.files[0].tooLarge, true);
  assert.equal(snap.files[0].status, 'modified');
  assert.equal(snap.files[0].hunks[0].kind, 'file');
});

test('uncommitted: a restaged path git cannot read degrades to a tooLarge entry instead of failing the snapshot', { skip: process.getuid?.() === 0 }, async () => {
  const r = repo();
  r.commit({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  fs.chmodSync(path.join(r.dir, 'a.txt'), 0o000);
  try {
    const { snap } = await snapOf(r, 'uncommitted', {});
    assert.deepEqual(paths(snap), ['a.txt']);
    assert.equal(snap.files[0].tooLarge, true);
  } finally {
    fs.chmodSync(path.join(r.dir, 'a.txt'), 0o644);
  }
});

test('an uncommitted snapshot works in a checkout whose path contains a colon, restaged paths included', async () => {
  const r = makeRepo({ dirName: 'co:lon' });
  repos.push(r);
  r.commit({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
  r.git('rm', '--cached', '-q', 'a.txt');
  r.write('a.txt', 'edited\n');
  r.write('new.txt', 'n\n');
  assert.ok(r.dir.includes(':'));
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.deepEqual(paths(snap), ['a.txt', 'new.txt']);
  assert.equal(snap.files.find((f) => f.path === 'a.txt').status, 'modified');
});

test('a failing batch restage falls back to per-path staging: good paths still diff, the bad one becomes tooLarge', async () => {
  const r = repo();
  r.commit({ 'a-bad.txt': 'bad\n', 'b-good.txt': 'one\n', 'c-good.txt': 'one\n' });
  r.git('rm', '--cached', '-q', 'a-bad.txt', 'b-good.txt', 'c-good.txt');
  r.git('config', 'filter.boom.clean', 'false');
  r.git('config', 'filter.boom.required', 'true');
  r.write('.gitattributes', 'a-bad.txt filter=boom\n');
  r.write('a-bad.txt', 'bad edited\n');
  r.write('b-good.txt', 'two\n');
  r.write('c-good.txt', 'three\n');
  const { snap } = await snapOf(r, 'uncommitted', {});
  const by = Object.fromEntries(snap.files.map((f) => [f.path, f]));
  assert.equal(by['a-bad.txt'].tooLarge, true);
  assert.equal(by['b-good.txt'].status, 'modified');
  assert.ok(by['b-good.txt'].hunks[0].lines.some((l) => l.text === 'two'));
  assert.ok(by['c-good.txt'].hunks[0].lines.some((l) => l.text === 'three'));
});

test('restaging several paths adds no exec call: the snapshot is still two', async () => {
  const r = repo();
  const names = ['a', 'b', 'c', 'd'].map((n) => `${n}.txt`);
  r.commit(Object.fromEntries(names.map((n) => [n, 'one\n'])));
  r.git('rm', '--cached', '-q', ...names);
  for (const n of names) r.write(n, 'two\n');
  const { snap } = await snapOf(r, 'uncommitted', {});
  assert.equal(snap.files.length, 4);
  assert.ok(snap.files.every((f) => f.status === 'modified'));
  assert.equal(cc.state.execCalls.length, 2);
});

test('an uncommitted snapshot works in a checkout whose path contains a newline, a quote, a backslash, a leading # or non-ASCII', async () => {
  for (const dirName of ['new\nline', 'q"u\\o', '#hash', 'café']) {
    const r = makeRepo({ dirName });
    repos.push(r);
    r.commit({ 'a.txt': 'one\n' });
    r.write('a.txt', 'two\n');
    const { snap } = await snapOf(r, 'uncommitted', {});
    assert.deepEqual(paths(snap), ['a.txt'], JSON.stringify(dirName));
    assert.ok(snap.files[0].hunks[0].lines.some((l) => l.t === 'del' && l.text === 'one'), 'HEAD objects resolved through the alternates entry');
  }
});

/** Points the fake cc's commands at `tmpdir` and returns the refusal code of an uncommitted snapshot of `dir`. */
async function snapshotWithTmp(dir, tmpdir) {
  cc.state.execEnv = { TMPDIR: tmpdir };
  return (await attempt(() => buildSnapshot({ kind: 'uncommitted', checkout: localPlace(dir) }))).code;
}

test('a relative TMPDIR is refused TEMP_UNUSABLE even when it names an existing dir outside the checkout', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.write('u.txt', 'u\n');
  const outside = path.join(path.dirname(r.dir), 'reltmp'); // `../reltmp` from inside the checkout: exists, outside it
  fs.mkdirSync(outside);
  const before = r.git('status', '--porcelain', '--untracked-files=all');
  assert.equal(await snapshotWithTmp(r.dir, '../reltmp'), 'TEMP_UNUSABLE');
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(r.git('status', '--porcelain', '--untracked-files=all'), before);
  assert.equal(cc.state.execCalls.filter(isScan).length, 1, 'refused by the scan script');
  assert.equal(cc.state.execCalls.filter(isFinish).length, 0);
});

test('a relative TMPDIR naming an existing dir inside the checkout is refused, and nothing is made there', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const inside = path.join(r.dir, 'reltmp');
  fs.mkdirSync(inside);
  assert.equal(await snapshotWithTmp(r.dir, 'reltmp'), 'TEMP_UNUSABLE');
  assert.deepEqual(fs.readdirSync(inside), []);
  assert.equal(fs.existsSync('/reltmp'), false, 'not resolved against cwd / either');
});

test('a TMPDIR containing a newline or a carriage return is refused TEMP_UNUSABLE before the private dir is made, and nothing is made there', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  for (const name of ['t\nmp', 't\rmp', 'tmp\n']) {
    const base = path.join(path.dirname(r.dir), name);
    fs.mkdirSync(base);
    assert.equal(await snapshotWithTmp(r.dir, base), 'TEMP_UNUSABLE', JSON.stringify(name));
    assert.deepEqual(fs.readdirSync(base), [], JSON.stringify(name));
  }
});

test('a symlinked index is refused INDEX_UNREADABLE, never followed into the private dir', async () => {
  // Invariant: SCAN copies only a regular index file; a symlinked one is refused and no private dir is left.
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const index = path.join(r.dir, '.git', 'index');
  const elsewhere = path.join(path.dirname(r.dir), 'index-elsewhere');
  fs.renameSync(index, elsewhere);
  fs.symlinkSync(elsewhere, index);
  const tmp = pinTmp();
  const res = await attempt(() => snapOf(r, 'uncommitted'));
  assert.equal(res.code, 'INDEX_UNREADABLE');
  assert.equal(res.reason.includes(tmp), false);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a FIFO index is refused INDEX_UNREADABLE without being opened', async () => {
  // Invariant: SCAN opens no index that is not a regular file, so a FIFO there cannot stall a read until the exec timeout.
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const index = path.join(r.dir, '.git', 'index');
  fs.rmSync(index);
  execFileSync('mkfifo', [index]);
  const tmp = pinTmp();
  const prev = process.env.CODE_REVIEW_GIT_TIMEOUT_MS;
  process.env.CODE_REVIEW_GIT_TIMEOUT_MS = '2000';
  try {
    assert.equal((await attempt(() => snapOf(r, 'uncommitted'))).code, 'INDEX_UNREADABLE');
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    if (prev === undefined) delete process.env.CODE_REVIEW_GIT_TIMEOUT_MS; else process.env.CODE_REVIEW_GIT_TIMEOUT_MS = prev;
    // A process still blocked opening the FIFO for reading gets a writer, then EOF; ENXIO: none is.
    try { fs.closeSync(fs.openSync(index, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch (e) { if (e.code !== 'ENXIO') throw e; }
  }
});

for (const [what, damage] of [
  ['a split index whose shared index file is missing', (dir, shared) => fs.rmSync(shared)],
  ['a split index whose shared index file is damaged', (dir, shared) => { fs.rmSync(shared); fs.writeFileSync(shared, 'junk'.repeat(64)); }],
  ['a damaged unsplit index', (dir) => fs.writeFileSync(path.join(dir, '.git', 'index'), 'junk'.repeat(64))],
  ['an empty index', (dir) => fs.writeFileSync(path.join(dir, '.git', 'index'), '')],
]) {
  test(`${what} refuses INDEX_UNREADABLE from a snapshot and a status, naming no temp path`, async () => {
    // Invariant: an index git cannot read is the refusal INDEX_UNREADABLE, never a plain Error, and leaves no private dir.
    const r = repo();
    r.commit({ 'a.txt': 'a\n' });
    let shared = null;
    if (what.startsWith('a split')) {
      r.git('update-index', '--split-index');
      shared = path.join(r.dir, '.git', fs.readdirSync(path.join(r.dir, '.git')).find((n) => n.startsWith('sharedindex.')));
    }
    damage(r.dir, shared);
    const tmp = pinTmp();
    for (const read of [() => snapOf(r, 'uncommitted'), () => statusOf(localPlace(r.dir))]) {
      const res = await attempt(read);
      assert.equal(res.code, 'INDEX_UNREADABLE');
      assert.equal(res.reason.includes(tmp) || res.reason.includes('cr-index-'), false, res.reason);
    }
    assert.deepEqual(fs.readdirSync(tmp), []);
  });
}

test('a git command failing on a readable index stays a loud plain Error, never INDEX_UNREADABLE', async () => {
  // Invariant: INDEX_UNREADABLE is answered only when git cannot read the index at all; any other failure keeps its stderr.
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bin-'));
  repos.push({ cleanup: () => fs.rmSync(bin, { recursive: true, force: true }) });
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const tmp = pinTmp();
  for (const [command, read] of [['diff', () => snapOf(r, 'uncommitted')], ['status', () => statusOf(localPlace(r.dir))]]) {
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a; do [ "$a" != ${command} ] || { echo "shim: no ${command}" >&2; exit 1; }; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
    cc.state.execEnv = { TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` };
    await assert.rejects(read(), (e) => !e.code && e.message.includes(`shim: no ${command}`));
  }
  assert.deepEqual(fs.readdirSync(tmp), []);
});

for (const [why, refuse] of [
  ['its ownership is dubious', () => ({ GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' })],
  ['its config cannot be parsed', (dir) => { fs.appendFileSync(path.join(dir, '.git', 'config'), '[broken\n'); return {}; }],
]) {
  test(`a repository git refuses as a whole because ${why} is a loud plain Error, never INDEX_UNREADABLE`, async () => {
    // Invariant: INDEX_UNREADABLE blames the index only when git can otherwise use the repository.
    const r = repo();
    r.commit({ 'a.txt': 'a\n' });
    // No global or system config, so no `safe.directory` of the machine's lets the owner check pass.
    cc.state.execEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...refuse(r.dir) };
    for (const read of [() => statusOf(localPlace(r.dir)), () => snapOf(r, 'uncommitted')]) {
      await assert.rejects(read(), (e) => !e.code && /dubious ownership|bad config/.test(e.message));
    }
  });
}

test('a failure after the private dir is made (the index cannot be copied) removes it and refuses TEMP_UNUSABLE', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const tmp = pinTmp();
  failing('cp', tmp);
  const res = await attempt(() => buildSnapshot({ kind: 'uncommitted', checkout: localPlace(r.dir) }));
  assert.equal(res.code, 'TEMP_UNUSABLE');
  assert.match(res.reason, /copying the index failed/);
  assert.equal(cc.state.execCalls.filter(isScan).length, 1);
  assert.deepEqual(fs.readdirSync(tmp), [], 'no cr-index-* left behind');
});

test('the scan\'s printed dir is checked structurally: one whose base holds a line terminator is used and removed; any other is a refusal', async (t) => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const base = path.join(path.dirname(r.dir), 'odd\nbase\r');
  const objects = path.join(r.dir, '.git', 'objects');
  const head = r.git('rev-parse', 'HEAD');
  t.mock.method(console, 'warn', () => {});
  // Stands in for a scan that printed such a dir: only the printed path differs from a real run.
  let printed = null;
  let made = null;
  cc.state.execHook = (b) => {
    if (!isScan(b)) return null;
    made = path.join(base, `cr-index-${b.argv[5]}`);
    fs.mkdirSync(path.join(made, 'objects', 'info'), { recursive: true });
    const dir = printed ?? made;
    const out = Buffer.from(`${dir}\0${objects}\0${head}\0${0}\0${0}\0`);
    return { status: 200, body: { exitCode: 0, stdout: out.toString('base64'), stderr: '' } };
  };
  const ok = await snapOf(r, 'uncommitted');
  assert.deepEqual(ok.snap.files, []);
  assert.equal(cc.state.execCalls.filter(isFinish)[0].argv[5], made, 'the finishing call used it');
  assert.equal(fs.existsSync(made), false, 'and removed it');
  for (const bad of ['', 'relative/cr-index-x', '/tmp/not-ours', '/tmp/cr-index-', '/tmp/cr-index-a/../cr-index-b', '/tmp/cr-index-0123456789abcdef01234567']) {
    printed = bad;
    cc.state.execCalls = [];
    const res = await attempt(() => snapOf(r, 'uncommitted'));
    assert.equal(res.code, 'TEMP_UNUSABLE', JSON.stringify(bad));
    assert.equal(cc.state.execCalls.filter(isFinish).length, 0, JSON.stringify(bad));
  }
  fs.rmSync(base, { recursive: true, force: true });
});

test('untracked paths past the argument budget are measured and diffed by the batched helpers, in order, with the same result', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const names = Array.from({ length: 1100 }, (_, i) => `${String(i).padStart(4, '0')}-${'n'.repeat(240)}.txt`);
  names.push(`${'z'.repeat(240)}-big.txt`);
  for (const n of names.slice(0, -1)) r.write(n, `${n.slice(0, 4)}\n`);
  r.write(names.at(-1), 'x'.repeat(50));
  const { snap } = await snapOf(r, 'uncommitted', {}, { maxUntracked: 2000, maxFileBytes: 20 });
  const [finish] = cc.state.execCalls.filter(isFinish);
  const passed = finish.argv.length - 16;
  assert.ok(passed > 0 && passed < names.length, `${passed} paths in the finishing call`);
  assert.ok(finish.argv.slice(16).join('').length <= ARGV_BUDGET);
  assert.equal(scriptCalls('ls -ldn').filter((b) => !isFinish(b)).length > 0, true, 'the rest were measured');
  const perFile = names.slice(0, -1).map((n) => {
    try { return execFileSync('git', ['-C', r.dir, ...DIFF_FLAGS, '--no-index', '--', '/dev/null', n], { encoding: 'utf8' }); } catch (e) { return e.stdout; }
  }).join('');
  assert.deepEqual(snap.files.slice(0, -1), parseDiff(perFile));
  assert.deepEqual([snap.files.at(-1).path, snap.files.at(-1).tooLarge], [names.at(-1), true]);
});

test('a TMPDIR that resolves inside the checkout, its .git, or onto the checkout itself is refused, and nothing is made there', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const sub = path.join(r.dir, 'sub');
  const inGit = path.join(r.dir, '.git', 'tmp');
  fs.mkdirSync(sub);
  fs.mkdirSync(inGit);
  const link = path.join(path.dirname(r.dir), 'link-to-sub'); // outside the checkout, but resolving into it
  fs.symlinkSync(sub, link);
  for (const tmp of [sub, inGit, r.dir, link]) {
    assert.equal(await snapshotWithTmp(r.dir, tmp), 'TEMP_UNUSABLE', tmp);
  }
  assert.deepEqual(fs.readdirSync(sub), []);
  assert.deepEqual(fs.readdirSync(inGit), []);
  assert.equal(fs.readdirSync(r.dir).some((n) => n.startsWith('cr-index-')), false);
});

test('a linked worktree refuses a TMPDIR inside the common git dir it shares with the main checkout', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const wt = fs.realpathSync(r.worktreeAdd(path.join(path.dirname(r.dir), 'wt'), 'wt-branch'));
  const inCommon = path.join(r.dir, '.git', 'tmp');
  fs.mkdirSync(inCommon);
  assert.equal(await snapshotWithTmp(wt, inCommon), 'TEMP_UNUSABLE');
  assert.deepEqual(fs.readdirSync(inCommon), []);
});

test('a TMPDIR that does not exist is refused TEMP_UNUSABLE; an absolute one outside the checkout works', async () => {
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  r.write('a.txt', 'b\n');
  assert.equal(await snapshotWithTmp(r.dir, path.join(path.dirname(r.dir), 'missing')), 'TEMP_UNUSABLE');
  const ok = path.join(path.dirname(r.dir), 'tmp-ok');
  fs.mkdirSync(ok);
  assert.equal(await snapshotWithTmp(r.dir, ok), undefined);
  assert.deepEqual(fs.readdirSync(ok), []);
});

test('the committed-snapshot cache is per place: one virtual path on two systems is diffed on each', async () => {
  // Two repos with identical commits (pinned identity and dates make the shas equal); only system b's marks a.txt
  // binary through .git/info/attributes, which is not part of any commit.
  const [a, b] = [repo(), repo()];
  for (const x of [a, b]) {
    x.commit({ 'a.txt': 'one\n' });
    x.branch('feat');
    x.commit({ 'a.txt': 'two\n' });
  }
  assert.equal(a.git('rev-parse', 'HEAD'), b.git('rev-parse', 'HEAD'));
  fs.writeFileSync(path.join(b.dir, '.git', 'info', 'attributes'), 'a.txt binary\n');
  const root = `/cr-remote-${path.basename(path.dirname(a.dir))}`;
  cc.state.systems = { sa: { root, dir: path.dirname(a.dir) }, sb: { root, dir: path.dirname(b.dir) } };
  try {
    const files = async (system) => {
      const at = { system, remoteId: null, path: `${root}/repo` };
      const shas = await resolveTarget(at, 'range', { base: 'main' });
      return (await buildSnapshot({ kind: 'range', repo: at, checkout: at, ...shas })).files.map((f) => [f.path, f.binary]);
    };
    assert.deepEqual(await files('sa'), [['a.txt', false]]);
    assert.deepEqual(await files('sb'), [['a.txt', true]]);
  } finally {
    cc.state.systems = {};
  }
});

test('the finishing call keeps the per-diff limit: a restaged re-diff or an untracked diff over maxDiffBytes is DIFF_TOO_LARGE, and the dir is gone', async () => {
  // Invariant: FINISH checks the redone tracked diff and the untracked diff each against maxDiffBytes (as every call did before), not only its total output cap.
  const big = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n'; // ~1.7 KB: under maxFileBytes, its diff over maxDiffBytes
  const limits = { maxDiffBytes: 1500, maxFileBytes: 5000 };
  const restaged = repo();
  restaged.commit({ 'a.txt': 'a\n' });
  restaged.git('rm', '--cached', '-q', 'a.txt');
  restaged.write('a.txt', big);
  const tmp = pinTmp();
  assert.equal((await attempt(() => snapOf(restaged, 'uncommitted', {}, limits))).code, 'DIFF_TOO_LARGE');
  const untracked = repo();
  untracked.commit({ 'a.txt': 'a\n' });
  untracked.write('u.txt', big);
  assert.equal((await attempt(() => snapOf(untracked, 'uncommitted', {}, limits))).code, 'DIFF_TOO_LARGE');
  assert.equal(cc.state.execCalls.filter(isFinish).length, 2, 'both were refused by the finishing call');
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('restaging records what git\'s own staging would: exec bit, symlink target, core.filemode=false, a clean filter; a safecrlf refusal is tooLarge', async () => {
  // Invariant: FINISH's hash-object + --cacheinfo staging gives the same mode and blob as `update-index --add` (compared with `git add` on the real index after the snapshot), and refuses where git refuses.
  for (const filemode of [true, false]) {
    const r = repo();
    r.git('config', 'core.filemode', String(filemode));
    r.git('config', 'filter.up.clean', 'tr a-z A-Z');
    r.commit({ '.gitattributes': 'filt.txt filter=up\n', 'exe.sh': 'echo hi\n', 'plain.txt': 'one\n', 'filt.txt': 'quiet\n', 'keep.txt': 'same\n' });
    fs.symlinkSync('plain.txt', path.join(r.dir, 'lnk'));
    fs.symlinkSync('exe.sh', path.join(r.dir, 'lnk2'));
    r.commit({});
    const restaged = ['exe.sh', 'plain.txt', 'filt.txt', 'keep.txt', 'lnk', 'lnk2'];
    r.git('rm', '--cached', '-q', ...restaged);
    fs.chmodSync(path.join(r.dir, 'exe.sh'), 0o755);
    r.write('plain.txt', 'two\n');
    r.write('filt.txt', 'louder\n');
    fs.rmSync(path.join(r.dir, 'lnk2'));
    fs.symlinkSync('filt.txt', path.join(r.dir, 'lnk2'));
    const { snap } = await snapOf(r, 'uncommitted');
    r.git('add', '--', ...restaged);
    const own = parseDiff(execFileSync('git', ['-C', r.dir, ...DIFF_FLAGS, 'HEAD'], { encoding: 'utf8' }));
    assert.deepEqual(snap.files, own, `core.filemode=${filemode}`);
    assert.equal(snap.files.some((f) => f.path === 'exe.sh'), filemode, 'the exec bit is a change only when core.filemode holds');
  }
  const r = repo();
  r.commit({ 'mixed.txt': 'a\nb\n' });
  r.git('config', 'core.autocrlf', 'true');
  r.git('config', 'core.safecrlf', 'true');
  r.git('rm', '--cached', '-q', 'mixed.txt');
  r.write('mixed.txt', 'a\r\nb\n');
  const { snap } = await snapOf(r, 'uncommitted');
  assert.deepEqual(snap.files.map((f) => [f.path, f.status, f.tooLarge]), [['mixed.txt', 'modified', true]]);
  assert.throws(() => r.git('add', 'mixed.txt'), /CRLF/, 'git itself refuses to stage it');
});

test('a scan that succeeded but whose output cannot be read leaves no private dir behind', async () => {
  // Invariant: once SCAN exits 0 its trap is disarmed and the dir is code-review's; a malformed header or a parts mismatch removes it (by id) before the error surfaces, and FINISH never runs.
  const r = repo();
  r.commit({ 'a.txt': 'a\n' });
  const tmp = pinTmp();
  const head = r.git('rev-parse', 'HEAD');
  const objects = path.join(r.dir, '.git', 'objects');
  let id = null;
  for (const output of [
    (dir) => `${dir}\0${objects}\0${head}\0${10}\0${0}\0`, // announces 10 tracked bytes, sends none
    () => 'no header at all',
  ]) {
    cc.state.execCalls = [];
    cc.state.execHook = (b) => {
      if (!isScan(b)) return null;
      id = b.argv[5];
      const dir = path.join(tmp, `cr-index-${id}`); // what a successful SCAN leaves for FINISH
      fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true });
      return { status: 200, body: { exitCode: 0, stdout: Buffer.from(output(dir)).toString('base64'), stderr: '' } };
    };
    await assert.rejects(snapOf(r, 'uncommitted'), /announced|malformed header/);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the dir the scan made is gone');
    const removal = cc.state.execCalls.filter((b) => b.argv[0] === 'sh' && b.argv[2].includes('rm -rf -- "$t/cr-index-$2"'));
    assert.deepEqual(removal.map((b) => b.argv[5]), [id]);
    assert.equal(cc.state.execCalls.filter(isFinish).length, 0);
  }
});

/** Puts a failing `tool` first on the target's PATH (`rm`: neither a script's trap nor an argv `rm` can remove the private dir). */
const failing = (tool, tmpdir) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bin-'));
  repos.push({ cleanup: () => fs.rmSync(bin, { recursive: true, force: true }) });
  fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  cc.state.execEnv = { TMPDIR: tmpdir, PATH: `${bin}:${process.env.PATH}` };
};

test('a private dir a script\'s cleanup cannot remove is warned, naming it; a successful snapshot is still answered and a refusal keeps its code', async (t) => {
  // Invariant: FINISH's trap failing after success exits DIR_LEFT, which warns and keeps the result; SCAN's or FINISH's trap failing after a failure keeps the failure's code; every left dir is warned by name.
  const tmp = pinTmp();
  failing('rm', tmp);
  const warn = t.mock.method(console, 'warn', () => {});
  const ok = repo();
  ok.commit({ 'a.txt': 'a\n' });
  ok.write('a.txt', 'b\n');
  assert.deepEqual(paths((await snapOf(ok, 'uncommitted')).snap), ['a.txt']);
  const [left] = fs.readdirSync(tmp);
  assert.match(left, /^cr-index-[0-9a-f]{24}$/);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(warn.mock.calls[0].arguments[0].includes(path.join(tmp, left)), warn.mock.calls[0].arguments[0]);

  // SCAN refuses (its diff is over the limit) and its trap cannot remove the dir: the code stands, the dir is warned by id.
  const big = repo();
  big.commit({ 'a.txt': 'a\n' });
  big.write('a.txt', lines(50));
  warn.mock.resetCalls();
  const scanned = await attempt(() => snapOf(big, 'uncommitted', {}, { maxDiffBytes: 100 }));
  assert.equal(scanned.code, 'DIFF_TOO_LARGE');
  const id = cc.state.execCalls.filter(isScan).at(-1).argv[5];
  assert.ok(warn.mock.calls.some((c) => c.arguments[0].includes(`cr-index-${id}`)), 'the scan\'s dir is warned');

  // FINISH refuses (its untracked diff is over the limit) and nothing can remove the dir: the code stands, the dir is warned.
  const untracked = repo();
  untracked.commit({ 'a.txt': 'a\n' });
  untracked.write('u.txt', lines(400));
  warn.mock.resetCalls();
  const finished = await attempt(() => snapOf(untracked, 'uncommitted', {}, { maxDiffBytes: 1500, maxFileBytes: 5000 }));
  assert.equal(finished.code, 'DIFF_TOO_LARGE');
  const dir = cc.state.execCalls.filter(isFinish).at(-1).argv[5];
  assert.ok(warn.mock.calls.some((c) => c.arguments[0].includes(dir)), 'the finish\'s dir is warned');
});
