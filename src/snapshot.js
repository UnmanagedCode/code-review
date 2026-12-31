import { createHash } from 'node:crypto';
import { parseDiff, fileLevelHunk, gitlink, under } from './diff.js';
import { Refusal } from './refusals.js';
import { placeKey } from './exec.js';
import { mapLimit, ROW_CONCURRENCY } from './limit.js';
import { errorLine } from './text.js';
import * as git from './git.js';

const CACHE_MAX = 32;
const cache = new Map(); // committed snapshots are immutable: `keyOf` -> {files, subs, fingerprint, hashes}
const keyOf = ({ kind, repo, baseSha, headSha }) => `${placeKey(repo)}\0${baseSha}\0${headSha}\0${kind}`;

/**
 * The `subs` of the committed snapshot kept for `at` ({kind, repo, baseSha, headSha}; [] when none is kept). A submodule can go
 * while the project's own commits stay, so whoever checks those commits checks these too, and calls `forgetSnapshot` when one is lost.
 */
export const keptSubs = (at) => cache.get(keyOf(at))?.subs ?? [];
export const forgetSnapshot = (at) => cache.delete(keyOf(at));

// Line counts at a commit are immutable: `${sha}\0${path}` -> count | null, least recently used dropped first.
const LINE_COUNTS_MAX = 4096;
const lineCountCache = new Map();
const countKey = (sha, path) => `${sha}\0${path}`;

/** Splits file content into lines; a trailing newline does not add an empty line. */
export function splitLines(content) {
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Whether `path` must not be shown as text: the diff's own verdict when the file is in it (git honours
 * .gitattributes and caps), a NUL scan of its content otherwise. `readLines` is called only for the scan, so a
 * flagged file is refused without being read; a missing file (null) is not binary.
 */
export async function isBinaryFile(snap, path, readLines) {
  const f = snap.files?.find((x) => x.path === path);
  if (f) return Boolean(f.binary || f.tooLarge);
  return ((await readLines()) ?? []).some((l) => l.includes('\0'));
}

/** Resolves a range or commit target to the two shas of a round: {headSha, baseSha}. Uncommitted shas come from the snapshot. */
export async function resolveTarget(repo, kind, target = {}) {
  const ref = kind === 'range' ? target.base : (target.sha ?? 'HEAD');
  git.checkRef(ref);
  const head = await git.headOf(repo);
  if (!head) throw new Refusal('UNBORN_HEAD', 'the checkout has no commits');
  if (kind === 'commit') {
    const headSha = await git.resolveCommit(repo, ref);
    return { headSha, baseSha: (await git.parentOf(repo, headSha)) ?? (await git.emptyTree(repo)) };
  }
  const base = await git.resolveCommit(repo, ref);
  const baseSha = await git.mergeBase(repo, base, head);
  if (!baseSha) throw new Refusal('NO_COMMON_ANCESTOR', `${ref} shares no history with HEAD`);
  return { headSha: head, baseSha };
}

const tooLargeFile = (rel, status = 'added') => {
  const f = { path: rel, oldPath: null, status, binary: false, tooLarge: true, additions: 0, deletions: 0, hunks: [] };
  f.hunks.push(fileLevelHunk(f));
  return f;
};

// What the finishing call is given, from the scan: which paths to restage, which untracked ones to pass (up to the
// count cap and ARGV_BUDGET), which lines to prefetch. Pure.
function planFinish(scan, limits, prefetch) {
  const files = parseDiff(scan.tracked);
  const others = new Set(scan.others);
  // A path HEAD has but the index lacks (`git rm --cached`) shows up deleted, and untracked unless ignored.
  // Staging it into the private index makes `diff HEAD` report the working tree against HEAD, once.
  // Every deleted path is a candidate (SCAN's one diff does not tell these from plain deletions): FINISH answers `-` for
  // one that is not on disk, and it stays deleted. Those listed untracked go first, outside the budget's cut and the cap
  // FINISH puts on the others.
  const present = new Set(files.filter((f) => f.status !== 'deleted').map((f) => f.path)); // a type change lists its path twice
  const gone = files.filter((f) => f.status === 'deleted' && !present.has(f.path)).map((f) => f.path);
  const restage = gone.filter((p) => others.has(p));
  const listed = restage.length;
  let restageBytes = restage.reduce((n, p) => n + Buffer.byteLength(p) + 1, 0);
  for (const p of gone.filter((x) => !others.has(x))) {
    restageBytes += Buffer.byteLength(p) + 1;
    if (restageBytes > git.ARGV_BUDGET) break; // the rest stay deleted
    restage.push(p);
  }
  const restaged = new Set(restage);
  const rels = scan.others.filter((p) => !restaged.has(p));
  // Past the count cap a path is tooLarge whatever its size, so only the first `maxUntracked` are measured.
  const counted = rels.slice(0, limits.maxUntracked);
  let passed = 0;
  for (let bytes = 0; passed < counted.length; passed++) {
    bytes += Buffer.byteLength(counted[passed]) + 1;
    if (bytes > git.ARGV_BUDGET) break; // the rest (rare) are measured and diffed by the batched helpers
  }
  const inDiff = new Map(files.map((f) => [f.path, f]));
  const reads = new Map();
  for (const { side, file } of prefetch) {
    if (side === 'old' ? !inDiff.has(file) : !inDiff.has(file) && !others.has(file)) continue;
    const at = side === 'old' ? (inDiff.get(file).oldPath ?? file) : file;
    reads.set(`${side}\0${at}`, { side, path: at });
  }
  return { files, restage, listed, rels, counted, passed, reads };
}

/**
 * The working tree against `base` ('' = HEAD) in two exec calls (scan, then finish), one entry per path: {files, head (the sha
 * diffed against), prefetched}.
 * `prefetch` ([{side, file}], thread anchors) names lines read in the finishing call; `prefetched` maps
 * `${side}\0${read path}` to null (absent), 'lazy' or {content}.
 */
async function uncommittedDiff(checkout, limits, prefetch, base) {
  const scan = await git.scanWorktree(checkout, { maxDiffBytes: limits.maxDiffBytes, base });
  // The private dir is ours until FINISH's trap removes it: a failure on the way there (or of FINISH) removes it.
  let plan;
  let done;
  try {
    plan = planFinish(scan, limits, prefetch);
    done = await git.finishWorktree(checkout, {
      dir: scan.dir, objects: scan.objects, head: scan.head, maxFileBytes: limits.maxFileBytes, maxDiffBytes: limits.maxDiffBytes,
      restage: plan.restage, listed: plan.listed, maxUnlisted: limits.maxUnlistedRestage, untracked: plan.counted.slice(0, plan.passed), prefetch: [...plan.reads.values()],
    });
  } catch (e) {
    await git.discardTemp(checkout, scan.dir);
    throw e;
  }
  const { restage, rels, counted, passed, reads } = plan;
  let { files } = plan;
  // Over the cap (O) or unreadable to git (F): listed, not diffed. Vanished (-): it stays deleted.
  const oversize = restage.filter((_, i) => done.restage[i] === 'O' || done.restage[i] === 'F');
  const capped = done.restage.filter((m) => m === 'C').length;
  if (capped) console.warn(`code-review: ${capped} paths missing from the index of ${checkout.path} are past the restage cap and show as deleted`);
  if (done.restage.includes('S')) files = parseDiff(done.tracked);
  files = files.filter((f) => !oversize.includes(f.path));
  const overflow = counted.slice(passed);
  const overflowSizes = overflow.length ? await git.sizes(checkout, overflow) : [];
  const deferred = [];
  const extra = [];
  for (const [i, rel] of rels.entries()) {
    if (i >= limits.maxUntracked) extra.push(tooLargeFile(rel));
    else if (i < passed) {
      const [size, how] = done.untracked[i].split(' ');
      if (how === 'D') deferred.push({ rel, size: Number(size) });
      else if (how !== 'd') extra.push(tooLargeFile(rel)); // vanished, or over the size cap
    } else {
      const size = overflowSizes[i - passed] ?? Infinity; // vanished mid-read: treat as too large to show
      if (size > limits.maxFileBytes) extra.push(tooLargeFile(rel));
      else deferred.push({ rel, size });
    }
  }
  let text = done.untrackedDiff;
  if (deferred.length) text += await git.diffUntrackedBatch(checkout, deferred, { maxBuffer: limits.maxDiffBytes });
  files.push(...parseDiff(text), ...extra, ...oversize.map((rel) => tooLargeFile(rel, 'modified')));
  const prefetched = new Map([...reads.keys()].map((k, i) => [k, done.prefetch[i]]));
  return { files, head: scan.head, prefetched };
}

/** Why a submodule's reference row stands without the submodule's files (`submoduleNote`). */
const NOTES = {
  repository: 'the submodule is not initialised in this checkout',
  commit: 'a commit the reference names is not in the local copy of the submodule',
  tooLarge: "the submodule's diff is over the size limit",
  conversion: "the project's own files at this path were replaced by, or replace, the submodule",
  unreadable: 'git could not read the submodule',
};

/** The diff of two commits with its submodules expanded: {files, subs, settled} (see `expand`). */
async function committed(place, from, to, limits) {
  const files = parseDiff(await git.diffBetween(place, from, to, { maxBuffer: limits.maxDiffBytes }));
  return expand(place, files, [from, to], limits);
}

/** The working tree of `place` against `base` ('' = HEAD) with its submodules expanded: what `expand` resolves, and `head`. */
async function workingTree(place, limits, prefetch, base = '') {
  const own = await uncommittedDiff(place, limits, prefetch, base);
  const all = await expand(place, own.files, [own.head, own.head], limits, prefetch);
  return { ...all, head: own.head, prefetched: new Map([...own.prefetched, ...all.prefetched]) };
}

/**
 * Puts each changed submodule's files, under its path, after its reference row in `files` (the diff of `commits`, read at
 * `place`); a row whose contents cannot be shown gets a `submoduleNote` instead, and one whose reference did not move (the
 * submodule only has uncommitted edits) gives way to its files. `prefetch` (see `uncommittedDiff`) is given when `files` is a
 * working-tree diff: submodules are then read from their working trees too. Resolves {files, subs, settled, prefetched}:
 * `subs` ([{path, place, baseSha, headSha, live}], nested ones included; `live`: the new side is the working tree) says where
 * the files under each path are read, and `settled` is false while a later read of the same commits may answer more. No
 * submodule in `files`: runs nothing.
 */
async function expand(place, files, commits, limits, prefetch = null) {
  const links = files.flatMap((f) => { const at = gitlink(f); return at ? [{ file: f, path: f.path, oldPath: f.oldPath, ...at }] : []; });
  if (!links.length) return { files, subs: [], settled: true, prefetched: new Map() };
  const found = await git.findSubmodules(place, commits, links);
  const contents = await mapLimit(links, ROW_CONCURRENCY, (link, i) => submoduleContents(files, link, found[i], limits, prefetch));
  const of = new Map(links.map((l, i) => [l.file, { ...contents[i], unmoved: l.file.status === 'modified' && l.from === l.to }]));
  return {
    files: files.flatMap((f) => {
      const c = of.get(f);
      if (!c) return [f];
      if (c.note) return [{ ...f, submoduleNote: c.note }];
      return c.unmoved ? c.files : [f, ...c.files];
    }),
    subs: contents.flatMap((c) => c.subs),
    settled: contents.every((c) => c.settled),
    prefetched: new Map(contents.flatMap((c) => [...c.prefetched])),
  };
}

// One submodule's part of `expand`: {files, subs, settled, prefetched, note}. Only what git says about this submodule becomes a note. A
// system that cannot answer is thrown: read as "no contents", it would make a refresh reset the verdicts inside.
async function submoduleContents(own, { path, from, to }, found, limits, prefetch) {
  const without = (note, settled) => ({ files: [], subs: [], settled, prefetched: new Map(), note });
  const inside = (p) => Boolean(p?.startsWith(`${path}/`));
  if (own.some((f) => inside(f.path) || inside(f.oldPath))) return without(NOTES.conversion, true);
  if (found.missing) return without(NOTES[found.missing], false);
  const baseSha = from ?? found.emptyTree;
  const headSha = to ?? found.emptyTree;
  const live = Boolean(prefetch && to && !found.place.gitDir);
  let diff;
  try {
    diff = live
      ? await workingTree(found.place, limits, prefetch.filter((p) => inside(p.file)).map((p) => ({ ...p, file: p.file.slice(path.length + 1) })), baseSha)
      : await committed(found.place, baseSha, headSha, limits);
  } catch (e) {
    if (e instanceof Refusal && e.code === 'DIFF_TOO_LARGE') return without(NOTES.tooLarge, true);
    if (e instanceof Refusal || e.exitCode === undefined) throw e;
    console.warn(`code-review: submodule ${path} at ${found.place.path} could not be read: ${errorLine(e)}`);
    return without(NOTES.unreadable, false);
  }
  return {
    files: under(path, diff.files).map((f) => ({ ...f, submodule: f.submodule ? `${path}/${f.submodule}` : path })),
    subs: [{ path, place: found.place, baseSha, headSha, live }, ...diff.subs.map((s) => ({ ...s, path: `${path}/${s.path}` }))],
    settled: diff.settled,
    prefetched: new Map([...diff.prefetched].map(([key, got]) => { const [side, at] = key.split('\0'); return [`${side}\0${path}/${at}`, got]; })),
    note: null,
  };
}

/** The refusal for a round whose commit is no longer in the object store. */
export const snapshotGone = (sha) => new Refusal('SNAPSHOT_GONE', `commit ${sha.slice(0, 8)} is no longer in the repository`);

/**
 * Builds the snapshot for one round: {files, subs, fingerprint, baseSha, headSha, lines(side, path)}.
 * Range and commit: `repo` (a place) supplies git objects for the given shas; `verified`: the caller already found both
 * in its object store, and checked `keptSubs`. Uncommitted: `checkout` (a place) supplies the working tree and HEAD (both
 * shas), in two exec calls, and two more per submodule read plus one that finds them; `prefetch` ([{side, file}]) names the
 * lines read in the second one.
 */
export async function buildSnapshot({ kind, repo, checkout, baseSha, headSha, verified = false, prefetch = [], limits: given = {} }) {
  const limits = { maxFileBytes: git.MAX_FILE_BYTES, maxUntracked: git.MAX_UNTRACKED_FILES, maxUnlistedRestage: git.MAX_UNLISTED_RESTAGE, maxDiffBytes: git.MAX_DIFF_BYTES, ...given };
  if (kind === 'uncommitted') {
    const { files, subs, head, prefetched } = await workingTree(checkout, limits, prefetch);
    const fingerprint = createHash('sha256').update(head).update(JSON.stringify(files)).digest('hex');
    return withLines({ kind, repo: checkout, baseSha: head, headSha: head, files, subs, fingerprint, hashes: contentHashes(head, head, files), prefetched });
  }
  const at = { kind, repo, baseSha, headSha };
  if (!verified) {
    const { missing, lost } = await git.checkObjects(repo, [baseSha, headSha], keptSubs(at));
    if (missing) throw snapshotGone(missing);
    if (lost) forgetSnapshot(at);
  }
  const key = keyOf(at);
  let entry = cache.get(key);
  if (entry) entry = structuredClone(entry);
  else {
    const { files, subs, settled } = await committed(repo, baseSha, headSha, limits);
    entry = { files, subs, fingerprint: createHash('sha256').update(headSha).update(JSON.stringify(files)).digest('hex'), hashes: contentHashes(baseSha, headSha, files) };
    if (settled) cache.set(key, structuredClone(entry));
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return withLines({ kind, repo, baseSha, headSha, ...entry, prefetched: new Map() });
}

/** The committed snapshot of a round if this process has built and kept it, else null; runs nothing. */
export function cachedSnapshot({ kind, repo, baseSha, headSha }) {
  const entry = cache.get(keyOf({ kind, repo, baseSha, headSha }));
  return entry ? withLines({ kind, repo, baseSha, headSha, ...structuredClone(entry), prefetched: new Map() }) : null;
}

// Per path: a hash of the round's shas and the file's whole diff entry (hunk texts, blob ids, modes), so any change to
// what the diff shows changes it. Kept beside `files`, never in them: `fingerprint` hashes `files` and is stored.
const contentHashes = (baseSha, headSha, files) => new Map(files.map((f) => [
  f.path, createHash('sha256').update(`${baseSha}\0${headSha}\0`).update(JSON.stringify(f)).digest('hex'),
]));

// The snapshot object: `lines(side, rel)` serves prefetched content, else reads it.
function withLines({ kind, repo, baseSha, headSha, files, subs, fingerprint, hashes, prefetched }) {
  const inner = [...subs].sort((a, b) => b.path.length - a.path.length); // a nested submodule before the one holding it
  /** Where the project path `p` is read: {place, baseSha, headSha, live, at (its path there)}. */
  const sourceOf = (p) => {
    const sub = inner.find((s) => p.startsWith(`${s.path}/`));
    return sub ? { ...sub, at: p.slice(sub.path.length + 1) } : { place: repo, baseSha, headSha, live: kind === 'uncommitted', at: p };
  };

  /**
   * Lines of `rel` on one side, or null when the file is absent there. `rel` is the file's current path. A submodule's
   * reference row has the one line its diff shows.
   */
  async function lines(side, rel) {
    const link = files.find((x) => x.path === rel && gitlink(x));
    const reference = link?.hunks[0].lines.find((l) => l.t === (side === 'old' ? 'del' : 'add'));
    if (reference) return [reference.text];
    const f = files.find((x) => x.path === rel);
    const at = side === 'old' ? (f?.oldPath ?? rel) : rel;
    const got = prefetched.get(`${side}\0${at}`);
    let content;
    if (got !== undefined && got !== 'lazy') content = got?.content ?? null;
    else {
      const src = sourceOf(at);
      if (side === 'new' && src.live) content = await git.readWorktreeFile(src.place, src.at);
      else content = await git.show(src.place, side === 'old' ? src.baseSha : src.headSha, src.at);
    }
    return content === null ? null : splitLines(content);
  }

  /**
   * `{old, new}` line counts per file, as `GET …/file` reports each side's `total`: null for a side the file lacks,
   * and both null for binary or tooLarge files. Modified and renamed files read the old side's count at their base commit
   * (cached, at most one exec per repository for every miss) and derive the new one: every old line is kept or deleted.
   */
  async function lineCounts(of) {
    const counted = (f) => !f.binary && !f.tooLarge && (f.status === 'modified' || f.status === 'renamed');
    const known = new Map();
    const misses = new Map(); // repository and base commit -> {src, paths: [[project path, its path there]]}
    for (const p of new Set(of.filter(counted).map((f) => f.oldPath ?? f.path))) {
      const src = sourceOf(p);
      const key = countKey(src.baseSha, src.at);
      if (!lineCountCache.has(key)) {
        const group = `${placeKey(src.place)}\0${src.baseSha}`;
        if (!misses.has(group)) misses.set(group, { src, paths: [] });
        misses.get(group).paths.push([p, src.at]);
        continue;
      }
      known.set(p, lineCountCache.get(key));
      lineCountCache.delete(key);
      lineCountCache.set(key, known.get(p)); // most recently used
    }
    await mapLimit([...misses.values()], ROW_CONCURRENCY, async ({ src, paths }) => {
      const got = await git.lineCountsAt(src.place, src.baseSha, paths.map(([, at]) => at));
      for (const [p, at] of paths) {
        known.set(p, got.get(at) ?? null);
        lineCountCache.set(countKey(src.baseSha, at), known.get(p));
        if (lineCountCache.size > LINE_COUNTS_MAX) lineCountCache.delete(lineCountCache.keys().next().value);
      }
    });
    return of.map((f) => {
      if (f.binary || f.tooLarge) return { old: null, new: null };
      if (f.status === 'added') return { old: null, new: f.additions };
      if (f.status === 'deleted') return { old: f.deletions, new: null };
      const old = known.get(f.oldPath ?? f.path) ?? null;
      return { old, new: old === null ? null : old + f.additions - f.deletions };
    });
  }

  /** The content hash of one file of this snapshot ('' when it is not in it). */
  const contentHash = (path) => hashes.get(path) ?? '';

  return { files, subs, fingerprint, baseSha, headSha, lines, lineCounts, contentHash };
}
