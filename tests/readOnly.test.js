// The read-only invariant over REST and MCP: no read touches a reviewed checkout. For every review kind on a main
// checkout and a linked worktree, every read route (and the store-only writes, which read the tree too) leaves the
// whole tree — working files, directories and `.git`, the common git dir included — byte- and mtime-identical,
// and leaves nothing in the system's TMPDIR. The exceptions (a clean/smudge filter, a split index's timestamp) are in
// docs/architecture.md, Git.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { world, editLines } from './_world.js';
import { lines, makeRepo, bindRepo, addSubmodule, initSubmodules, commitReference } from './_git.js';
import { tempStore } from './_store.js';
import { start } from '../server.js';

let server;
let base;
let dist;
let bootStore;
let w;
const cleanups = [];
before(async () => {
  bootStore = tempStore();
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ro-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html>');
  server = await start({ port: 0, distDir: dist });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dist, { recursive: true, force: true });
  bootStore.cleanup();
});
afterEach(() => { w?.cleanup(); w = null; while (cleanups.length) cleanups.pop()(); });

const call = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json();
  assert.ok(res.status < 300, `${method} ${url}: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json;
};
// Every MCP read runs in both formats, so the text rendering is proven read-only too.
const mcp = async (tool, args) => {
  for (const format of ['json', 'text']) {
    const out = await call('POST', '/mcp', { tool, arguments: args, caller: { sessionId: 's-agent', project: 'app' }, format });
    assert.ok(!out.error && (format === 'json' ? out.structured : typeof out.text === 'string'), `${tool} ${format}: ${JSON.stringify(out).slice(0, 300)}`);
  }
};

/** Path → content hash, size and mtime of every file, and path → mtime of every directory, under `dir` (symlinks not followed). */
function treeSig(dir) {
  const out = {};
  const walk = (p) => {
    const s = fs.lstatSync(p);
    const rel = path.relative(dir, p) || '.';
    if (s.isDirectory()) {
      out[`${rel}/`] = s.mtimeMs;
      for (const name of fs.readdirSync(p)) walk(path.join(p, name));
    } else {
      const bytes = s.isSymbolicLink() ? Buffer.from(fs.readlinkSync(p)) : fs.readFileSync(p);
      out[rel] = `${createHash('sha256').update(bytes).digest('hex')} ${s.size} ${s.mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

/** A dirty checkout: tracked edits, a restaged `rm --cached` path, untracked files, a stat-dirty file. */
function dirty(co) {
  co.commit({ 'r.txt': 'r1\n', 'c.txt': lines(5, 'c') });
  co.git('rm', '--cached', '-q', 'r.txt');
  co.write('r.txt', 'r2\n');
  co.write('a.js', editLines({ 4: 'live-4' }));
  co.write('u1.txt', 'u1\n');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(co.dir, 'b.js'), future, future);
}

for (const where of ['main', 'worktree']) {
  test(`every read route leaves the ${where} checkout, its git dirs and TMPDIR untouched, for range, commit and uncommitted reviews`, async () => {
    w = await world();
    w.session('s-agent');
    const first = w.repo.git('rev-parse', 'HEAD');
    const co = where === 'main' ? w.repo : w.addWorktree();
    const worktree = where === 'main' ? null : 'feature';
    co.commit({ 'a.js': editLines({ 2: 'two' }), 'n.js': 'n1\nn2\n' });
    const ids = {};
    for (const kind of ['range', 'commit', 'uncommitted']) {
      ids[kind] = (await call('POST', '/reviews', { project: 'app', worktree, kind, ...(kind === 'range' ? { base: first } : {}) })).review.id;
    }
    // A second range round, so comparisons and past rounds have something to read.
    co.commit({ 'b.js': editLines({ 3: 'b-three' }, 10) });
    await call('POST', `/reviews/${ids.range}/refresh`, {});
    const roundTwoHead = co.git('rev-parse', 'HEAD');
    dirty(co);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ro-tmp-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    w.cc.state.execEnv = { TMPDIR: tmp };
    const roots = [w.repo.dir, ...(where === 'worktree' ? [co.dir] : [])];
    const sig = () => roots.map(treeSig);
    const before = sig();

    for (const [kind, id] of Object.entries(ids)) {
      const line = kind === 'uncommitted' ? 4 : 2;
      const t = (await call('POST', `/reviews/${id}/threads`, { anchor: { kind: 'lines', file: 'a.js', side: 'new', startLine: line }, kind: 'comment', body: 'see n.js#L1' })).thread;
      await call('POST', `/reviews/${id}/threads/${t.id}/messages`, { body: 'and a.js#L1-L2' });
      await call('PATCH', `/reviews/${id}/threads/${t.id}`, { status: 'resolved' });
      await call('GET', `/reviews/${id}`);
      const diff = await call('GET', `/reviews/${id}/diff`);
      await call('GET', `/reviews/${id}/diff?file=a.js`);
      await call('GET', `/reviews/${id}/file?path=a.js&side=new`);
      await call('GET', `/reviews/${id}/file?path=a.js&side=old&start=1&end=2`);
      await call('GET', `/reviews/${id}/commits`);
      await mcp('get_review', { review: id });
      await mcp('list_threads', { review: id, status: 'all' });
      await mcp('get_hunk', { review: id, file: 'a.js' });
      if (kind !== 'uncommitted') {
        const hunk = diff.files.find((f) => f.path === 'a.js').hunks[0].id;
        await call('PUT', `/reviews/${id}/hunks/${hunk}/verdict`, { verdict: 'accepted' });
        await call('POST', `/reviews/${id}/accept-file`, { file: 'a.js', hunkIds: [hunk] });
      }
      if (kind === 'range') {
        await call('GET', `/reviews/${id}/rounds/1`);
        await call('GET', `/reviews/${id}/diff?round=1`);
        await call('GET', `/reviews/${id}/compare?from=1&to=2`);
        await call('GET', `/reviews/${id}/diff?commit=${roundTwoHead}`);
      }
    }
    await call('GET', '/reviews?project=app');
    await call('GET', '/inbox');
    await call('GET', `/checkout?project=app${worktree ? `&worktree=${worktree}` : ''}`);
    await call('GET', `/checkout/commits?project=app${worktree ? `&worktree=${worktree}` : ''}`);
    await call('GET', '/projects');

    assert.deepEqual(sig(), before);
    assert.deepEqual(fs.readdirSync(tmp), [], 'no private dir left in TMPDIR');
  });
}

for (const where of ['main', 'worktree']) {
  for (const via of ['.git/hooks', 'core.hooksPath']) {
    test(`no read runs the repository's post-index-change hook, installed in ${via}, on the ${where} checkout`, async () => {
      // Invariant: reads write the private index only and run no hook of the repo's: a post-index-change hook that writes into the checkout never fires.
      w = await world();
      w.session('s-agent');
      const co = where === 'main' ? w.repo : w.addWorktree();
      const worktree = where === 'main' ? null : 'feature';
      dirty(co); // a stat-dirty file and an `rm --cached` path: the private index is refreshed and restaged
      const hooks = via === '.git/hooks' ? path.join(w.repo.dir, '.git', 'hooks') : path.join(path.dirname(w.repo.dir), 'hooks');
      const ran = path.join(co.dir, 'hook-ran');
      fs.mkdirSync(hooks, { recursive: true });
      fs.writeFileSync(path.join(hooks, 'post-index-change'), `#!/bin/sh\necho ran >> '${ran}'\n`, { mode: 0o755 });
      if (via === 'core.hooksPath') w.repo.git('config', 'core.hooksPath', hooks);
      co.git('update-index', '--force-write-index');
      assert.ok(fs.existsSync(ran), 'the hook is live for a write of the index');
      fs.rmSync(ran);
      const roots = [w.repo.dir, ...(where === 'worktree' ? [co.dir] : [])];
      const before = roots.map(treeSig);

      const { review } = await call('POST', '/reviews', { project: 'app', worktree, kind: 'uncommitted' });
      await call('GET', `/reviews/${review.id}`);
      await call('GET', `/reviews/${review.id}/diff`);
      await call('GET', '/reviews?project=app');
      await call('GET', `/checkout?project=app${worktree ? `&worktree=${worktree}` : ''}`);

      assert.equal(fs.existsSync(ran), false, 'the hook did not run');
      assert.deepEqual(roots.map(treeSig), before);
    });
  }
}

/** Rewrites `co`'s HEAD commit as one carrying a signature header; returns its sha. */
function signHead(co) {
  const signature = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n c2ln\n -----END PGP SIGNATURE-----';
  const commit = execFileSync('git', ['-C', co.dir, 'cat-file', 'commit', 'HEAD'], { encoding: 'utf8' }).replace('\n\n', `\n${signature}\n\n`);
  const sha = execFileSync('git', ['-C', co.dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: commit, encoding: 'utf8' }).trim();
  co.git('reset', '-q', '--soft', sha);
  return sha;
}

test('no read runs the program the repository\'s config names for checking signatures: commit lists and the reads that follow a rebase', async () => {
  // Invariant: log.showSignature and gpg.program in a reviewed repo's config run nothing: not over the commit list, the
  // commit picker or one commit, nor over the patch ids a follow reads from a signed base and range.
  w = await world();
  w.session('s-agent');
  const co = w.addWorktree();
  co.commit({ 'a.js': editLines({ 2: 'two' }) }, 'c1');
  const signedBase = signHead(co);
  co.commit({ 'n.js': 'n1\n' }, 'c2');
  const { review } = await call('POST', '/reviews', { project: 'app', worktree: 'feature', base: signedBase });
  w.repo.commit({ 'up.txt': 'upstream\n' });
  co.git('rebase', '-q', 'main');
  const signedHead = signHead(co);
  const ran = path.join(co.dir, 'gpg-ran');
  const gpg = path.join(path.dirname(w.repo.dir), 'gpg');
  fs.writeFileSync(gpg, `#!/bin/sh\necho ran >> '${ran}'\nexit 1\n`, { mode: 0o755 });
  w.repo.git('config', 'gpg.program', gpg);
  w.repo.git('config', 'log.showSignature', 'true');
  co.git('log', '-1');
  assert.ok(fs.existsSync(ran), 'the program is live for a plain log of a signed commit');
  fs.rmSync(ran);
  const roots = [w.repo.dir, co.dir];
  const before = roots.map(treeSig);

  const got = await call('GET', `/reviews/${review.id}`);
  assert.deepEqual([got.review.round, got.review.synced?.auto], [2, true], 'the follow read the signed base\'s patch id');
  await call('GET', `/reviews/${review.id}/commits`);
  await call('GET', '/checkout/commits?project=app&worktree=feature');
  await call('GET', `/checkout/commit?project=app&worktree=feature&ref=${signedHead}`);

  assert.equal(fs.existsSync(ran), false, 'the program did not run');
  assert.deepEqual(roots.map(treeSig), before);
});

for (const [packed, hostile] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`reading an uncommitted review with an unchanged restaged path (rm --cached, file byte-identical) leaves .git untouched, its blob ${packed ? 'packed' : 'loose'}${hostile ? ', with git location variables in the target\'s environment' : ''}`, async () => {
    // Invariant: restaging a path whose blob is already in the real object store neither writes nor freshens it (no loose object or pack mtime moves): blobs are written only to the private dir.
    // Hostile: GIT_ALTERNATE_OBJECT_DIRECTORIES naming the real store, and GIT_INDEX_FILE and GIT_DIR naming another repo's index and git dir, inherited from the target's environment, change nothing: every command unsets them first.
    // Uncleared, the foreign index would show: SCAN and PROBE's status would read it (its entries name objects this repo lacks), giving a wrong answer or a failed request, either of which the asserts below catch.
    w = await world();
    w.repo.commit({ 'r.txt': 'unchanged\n', 's.txt': 's1\n' });
    if (packed) w.repo.git('gc', '-q');
    w.repo.git('rm', '--cached', '-q', 'r.txt', 's.txt');
    w.repo.write('s.txt', 's2\n'); // a changed restage beside it
    w.addWorktree(); // clean: PROBE's status must say so
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ro-tmp-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const other = makeRepo();
    cleanups.push(() => other.cleanup());
    other.commit({ 'elsewhere.txt': 'x\n' });
    w.cc.state.execEnv = { TMPDIR: tmp, ...(hostile ? {
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(w.repo.dir, '.git', 'objects'),
      GIT_INDEX_FILE: path.join(other.dir, '.git', 'index'),
      GIT_DIR: path.join(other.dir, '.git'),
    } : {}) };
    // Age everything in the object store, so a freshen (utime to now) cannot land on the same timestamp.
    const old = new Date('2020-01-01T00:00:00Z');
    const age = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) age(q); else fs.utimesSync(q, old, old); } };
    age(path.join(w.repo.dir, '.git', 'objects'));
    const before = treeSig(w.repo.dir);
    const otherBefore = treeSig(other.dir);
    const { review } = await call('POST', '/reviews', { project: 'app', kind: 'uncommitted' });
    const got = await call('GET', `/reviews/${review.id}`);
    assert.deepEqual(got.files.map((f) => f.path), ['s.txt'], 'the unchanged path has no entry; the changed one is modified');
    await call('GET', `/reviews/${review.id}/diff`);
    await call('GET', '/reviews?project=app');
    const co = (await call('GET', '/checkout?project=app&worktree=feature')).checkout;
    assert.deepEqual([co.exists, co.dirty], [true, false], 'the clean worktree is clean');
    assert.deepEqual(treeSig(w.repo.dir), before);
    assert.deepEqual(treeSig(other.dir), otherBefore, 'nor is the other repo touched');
    assert.deepEqual(fs.readdirSync(tmp), []);
  });
}

test('git trace variables in the target\'s environment make no read write a file, in the tree or anywhere', async () => {
  // Invariant: every command unsets git's GIT_TRACE* / GIT_TRACE2* family first, so an inherited trace target never turns a read into a write.
  w = await world();
  const first = w.repo.git('rev-parse', 'HEAD');
  const wt = w.addWorktree();
  wt.commit({ 'a.js': editLines({ 2: 'two' }) });
  w.repo.write('a.js', editLines({ 4: 'live' }));
  const range = (await call('POST', '/reviews', { project: 'app', worktree: 'feature', base: first })).review;
  const unc = (await call('POST', '/reviews', { project: 'app', kind: 'uncommitted' })).review;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ro-tmp-'));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const targets = { GIT_TRACE: path.join(w.repo.dir, 'trace.log'), GIT_TRACE2_EVENT: path.join(w.repo.dir, 'trace2.json'),
    GIT_TRACE_PERFORMANCE: path.join(wt.dir, 'perf.log'), GIT_TRACE2_PERF: path.join(tmp, 'perf2.log') };
  w.cc.state.execEnv = { TMPDIR: tmp, ...targets };
  const roots = [w.repo.dir, wt.dir];
  const before = roots.map(treeSig);
  for (const id of [range.id, unc.id]) {
    await call('GET', `/reviews/${id}`);
    await call('GET', `/reviews/${id}/diff`);
    await call('GET', `/reviews/${id}/file?path=a.js&side=old&start=1&end=2`);
  }
  await call('GET', '/reviews?project=app');
  await call('GET', '/checkout?project=app&worktree=feature');
  await call('GET', '/checkout/commits?project=app');
  assert.deepEqual(roots.map(treeSig), before);
  for (const f of Object.values(targets)) assert.equal(fs.existsSync(f), false, f);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('reads that follow a rebase (a branch base, an all-hex branch base, a fork-point commit base and an own-commit base remapped by patch id) leave the worktree, its git dirs and TMPDIR untouched', async () => {
  // Invariant: following a history rewrite runs only reads on the checkout (PROBE's ancestry, merge-base, the patch-id
  // script, diff, and `refOf` deciding the all-hex `deadbeef` is a branch): every read route, the first three reviews each
  // first followed by a different one, leaves the whole tree,
  // .git and the common git dir byte- and mtime-identical, and nothing in TMPDIR. The follow writes the store only.
  w = await world();
  w.session('s-agent');
  const fork = w.repo.git('rev-parse', 'HEAD');
  const co = w.addWorktree();
  const c1 = co.commit({ 'a.js': editLines({ 2: 'two' }) }, 'c1');
  co.commit({ 'n.js': 'n1\nn2\n' }, 'c2');
  w.repo.git('branch', 'deadbeef', 'main');
  const ids = {};
  for (const [name, base] of [['branch', undefined], ['fork', fork], ['own', c1], ['hex', 'deadbeef']]) {
    ids[name] = (await call('POST', '/reviews', { project: 'app', worktree: 'feature', ...(base ? { base } : {}) })).review.id;
    await call('POST', `/reviews/${ids[name]}/threads`, { anchor: { kind: 'lines', file: 'n.js', side: 'new', startLine: 1 }, kind: 'comment', body: 'see a.js#L2' });
  }
  w.repo.commit({ 'up.txt': 'upstream\n' });
  w.repo.git('branch', '-f', 'deadbeef', 'main');
  co.git('rebase', '-q', 'main');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ro-tmp-'));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  w.cc.state.execEnv = { TMPDIR: tmp };
  const roots = [w.repo.dir, co.dir];
  const before = roots.map(treeSig);

  await call('GET', `/reviews/${ids.branch}/diff`);
  await mcp('list_threads', { review: ids.fork, status: 'all' });
  await call('GET', '/reviews?project=app');
  for (const id of Object.values(ids)) {
    const got = await call('GET', `/reviews/${id}`);
    assert.deepEqual([got.review.round, got.review.synced?.auto], [2, true], id);
    assert.equal(got.files.some((f) => f.path === 'up.txt'), false);
    await call('GET', `/reviews/${id}/diff?file=n.js`);
    await call('GET', `/reviews/${id}/file?path=n.js&side=new`);
    await call('GET', `/reviews/${id}/commits`);
    await mcp('get_review', { review: id });
    await mcp('list_threads', { review: id, status: 'all' });
    await mcp('get_hunk', { review: id, file: 'n.js' });
    await call('GET', `/reviews/${id}/rounds/1`);
    await call('GET', `/reviews/${id}/compare?from=1&to=2`);
  }
  assert.equal((await call('GET', `/reviews/${ids.own}`)).review.target.base, co.git('rev-parse', 'HEAD~1'));
  assert.equal((await call('GET', `/reviews/${ids.hex}`)).review.target.base, 'deadbeef', 'the all-hex branch base followed as a ref');
  await call('GET', '/inbox');

  assert.deepEqual(roots.map(treeSig), before);
  assert.deepEqual(fs.readdirSync(tmp), [], 'no private dir left in TMPDIR');
});

/**
 * A project whose range since `base` moves submodule `dep` (and, inside it, `dep/deps/bar`), removes `old`, adds `new` and
 * points `lag` at a commit only its upstream has. `co` is the changed checkout; `next()` commits the second round.
 */
async function submoduleProject(inWorktree, tag) {
  const upstream = (files) => { const r = makeRepo(); cleanups.push(() => r.cleanup()); r.commit(files); return r; };
  // Line counts are cached per commit across tests, so each case has content of its own.
  const [before, after] = [lines(9, tag), lines(9, tag).replace(`${tag}2\n`, 'edited\n')];
  const inner = upstream({ 'deep.c': before, 'k.c': 'k1\n', 'r.c': 'r1\n' });
  const lib = upstream({ 'l.c': before, 'm.c': 'm1\n', 'r.c': 'r1\n' });
  const plain = upstream({ 'p.c': before });
  const added = upstream({ 'q.c': before }); // its own, or git shows `old` renamed to `new`
  addSubmodule(lib, inner, 'deps/bar');
  lib.commit({}, 'add inner');
  addSubmodule(w.repo, lib, 'dep');
  for (const at of ['old', 'lag']) addSubmodule(w.repo, plain, at);
  const base = w.repo.commit({}, 'add submodules');
  initSubmodules(w.repo);
  const at = inWorktree ? w.addWorktree() : w.repo;
  initSubmodules(at);
  const dep = bindRepo(path.join(at.dir, 'dep'), () => {});
  const pull = (sha) => {
    dep.git('-c', 'protocol.file.allow=always', 'fetch', '-q', 'origin');
    dep.git('checkout', '-q', sha);
    initSubmodules(dep);
  };
  pull(lib.commit({ 'l.c': after }, 'edit'));
  at.git('rm', '-q', 'old');
  addSubmodule(at, added, 'new');
  at.commit({}, 'bump, remove and add');
  const next = () => {
    pull(commitReference(lib, 'deps/bar', inner.commit({ 'deep.c': after }, 'edit')));
    at.commit({}, 'bump the nested one');
    commitReference(at, 'lag', plain.commit({ 'p.c': after }, 'not fetched'));
  };
  return { co: at, dep, base, next, upstreams: [inner, lib, plain, added] };
}

for (const where of ['main', 'worktree', 'deleted worktree']) {
  test(`every read route leaves a project with submodules untouched, its stores and upstreams included (${where})`, async () => {
    // Invariant: reading a moved, a nested, an added, a removed and a lagging submodule, from its checkout, from the store a
    // removal or a deleted worktree leaves, and in an uncommitted review from the working trees of a dirty one, the dirty one
    // inside it (edits, staged and untracked files, a path to restage, a stale index) and one moved and dirty, writes nothing in
    // the project, any submodule, any git dir or TMPDIR, and leaves the upstreams alone.
    w = await world();
    w.session('s-agent');
    const deleted = where === 'deleted worktree';
    const { co, dep, base: first, next, upstreams } = await submoduleProject(where !== 'main', `${where[0]}-`);
    const worktree = where === 'main' ? null : 'feature';
    const ids = {};
    for (const kind of ['range', 'commit', 'uncommitted']) {
      ids[kind] = (await call('POST', '/reviews', { project: 'app', worktree, kind, ...(kind === 'range' ? { base: first } : {}) })).review.id;
    }
    next();
    const refresh = () => call('POST', `/reviews/${ids.range}/refresh`, {});
    const head = co.git('rev-parse', 'HEAD~1');
    if (deleted) {
      await refresh();
      w.repo.git('merge', '-q', 'br-feature');
      w.repo.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init', '--recursive', 'dep', 'new');
      co.destroy();
    } else {
      // In the submodule and in the one inside it: a tracked edit, a staged and an untracked file, a restaged `rm --cached` path, a stale index.
      const future = new Date(Date.now() + 5000);
      for (const [dir, edited, stale] of [['dep', 'l.c', 'm.c'], ['dep/deps/bar', 'deep.c', 'k.c']]) {
        const sub = bindRepo(path.join(co.dir, dir), () => {});
        sub.write(edited, `live\n${lines(9, 'x')}`);
        sub.write('s.c', 'staged\n');
        sub.git('add', 's.c');
        sub.write('u.c', 'untracked\n');
        sub.git('rm', '--cached', '-q', 'r.c');
        fs.utimesSync(path.join(sub.dir, stale), future, future);
      }
      const ahead = bindRepo(path.join(co.dir, 'new'), () => {}); // moved and dirty
      ahead.commit({ 'q.c': 'committed\n' });
      ahead.write('q.c', 'committed\nlive\n');
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ro-tmp-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    w.cc.state.execEnv = { TMPDIR: tmp };
    const roots = [w.repo.dir, ...(where === 'worktree' ? [co.dir] : []), ...upstreams.map((u) => u.dir)];
    const before = roots.map(treeSig);

    if (!deleted) await refresh();
    const moved = [['dep/l.c', 'old'], ['dep/l.c', 'new'], ['new/q.c', 'new'], ['old/p.c', 'old']];
    for (const [id, reads] of [[ids.commit, moved], [ids.range, [...moved, ['dep/deps/bar/deep.c', 'old'], ['dep/deps/bar/deep.c', 'new']]]]) {
      const { files } = await call('GET', `/reviews/${id}/diff`);
      for (const [file, side] of reads) {
        const f = files.find((x) => x.path === file);
        assert.ok(f, `${file} in ${files.map((x) => x.path).join()}`);
        if (f.status === 'modified') assert.deepEqual(f.lineCount, { old: 9, new: 9 }, file);
        await call('GET', `/reviews/${id}/file?path=${file}&side=${side}`);
        await call('POST', `/reviews/${id}/threads`, { anchor: { kind: 'lines', file, side, startLine: 2 }, kind: 'comment', body: 'see dep/m.c#L1' });
        await mcp('get_hunk', { review: id, file });
      }
      await call('GET', `/reviews/${id}`);
      await mcp('get_review', { review: id });
      await mcp('list_threads', { review: id, status: 'all' });
    }
    const { files } = await call('GET', `/reviews/${ids.range}`);
    assert.ok(files.find((f) => f.path === 'lag').submoduleNote, 'a commit only the upstream has is not fetched');
    await call('GET', `/reviews/${ids.range}/diff?round=1`);
    await call('GET', `/reviews/${ids.range}/compare?from=1&to=2`);
    await call('GET', `/reviews/${ids.range}/diff?commit=${head}`);
    await call('GET', `/reviews/${ids.uncommitted}`);
    if (!deleted) {
      const id = ids.uncommitted;
      const live = (await call('GET', `/reviews/${id}/diff`)).files.map((f) => f.path);
      assert.deepEqual(live, ['dep/deps/bar/deep.c', 'dep/deps/bar/s.c', 'dep/deps/bar/u.c', 'dep/l.c', 'dep/s.c', 'dep/u.c', 'lag', 'new', 'new/q.c']);
      for (const file of ['dep/l.c', 'dep/deps/bar/deep.c', 'dep/s.c', 'dep/u.c', 'new', 'new/q.c']) {
        await call('POST', `/reviews/${id}/threads`, { anchor: { kind: 'lines', file, side: 'new', startLine: 1 }, kind: 'comment', body: 'see dep/m.c#L1' });
        await call('GET', `/reviews/${id}/file?path=${file}&side=new`);
        await mcp('get_hunk', { review: id, file });
      }
      await call('POST', `/reviews/${id}/refresh`, {});
      await mcp('get_review', { review: id });
      await mcp('list_threads', { review: id, status: 'all' });
    }
    await call('GET', '/reviews?project=app');
    await call('GET', `/checkout?project=app${where === 'worktree' ? '&worktree=feature' : ''}`);

    assert.deepEqual(roots.map(treeSig), before);
    assert.deepEqual(fs.readdirSync(tmp), [], 'no private dir left in TMPDIR');
  });
}
