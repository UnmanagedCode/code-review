import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tempStore } from './_store.js';
import { migrateStore } from '../src/migrate.js';
import { start } from '../server.js';
import * as store from '../src/store.js';

let s;
beforeEach(() => { s = tempStore(); });
afterEach(() => s.cleanup());

// Sorted by id: readdir order is not.
const stored = () => store.list().sort((a, b) => a.id.localeCompare(b.id));
const fileOf = (id) => path.join(s.dir, 'reviews', `${id}.json`);
const HUMAN = { kind: 'human' };
const AGENT = { kind: 'session', sessionId: 's-a', role: 'author' };
const msg = (seq, at, author = HUMAN) => ({ id: `m${seq}`, seq, at, author, body: 'x' });

const EMPTY_GROUPS = { groups: [], retiredGroups: [], nextGroup: 1, sinceProposal: { dropped: 0, newHunkIds: [] } };

/**
 * A review file in the shape written before `lastActivityAt` and `agentSeq` existed. It has the group fields and submission
 * kinds already, unless `legacy`: the shape before groups.
 */
function seed(id, { messages = [], verdicts = {}, rounds = [], submissions = [], legacy = false, noAuthor = false, current = false, ...extra } = {}) {
  const review = {
    id, project: 'app', worktree: null, author: null, status: 'open', createdAt: '2026-01-01T00:00:00.000Z', rev: 3, seq: 9, humanSeq: 0,
    rounds: [{ n: 1, createdAt: '2026-01-01T00:00:00.000Z', submittedAt: null, ...(current ? { hunkIds: null, sync: null } : {}) }, ...rounds],
    verdicts, threads: messages.length ? [{ id: 't1', messages }] : [],
    submissions: legacy ? submissions : submissions.map((s) => ({ kind: 'round', ...s })),
    ...(legacy ? {} : EMPTY_GROUPS), ...(current ? { viewedFiles: {}, followBlocked: null, requestedBase: null } : {}), ...extra,
  };
  if (noAuthor) delete review.author;
  fs.mkdirSync(path.dirname(fileOf(id)), { recursive: true });
  fs.writeFileSync(fileOf(id), JSON.stringify(review, null, 2));
}

test('lastActivityAt is backfilled as the latest of createdAt, messages, verdicts, rounds and submissions', async () => {
  // Invariant: backfill takes the string max over createdAt, every message at, verdict at, round createdAt, submission composedAt and non-null deliveredAt.
  seed('r-000000000a');
  seed('r-000000000b', { messages: [msg(1, '2026-01-03T00:00:00.000Z'), msg(2, '2026-01-02T00:00:00.000Z')] });
  seed('r-000000000c', { messages: [msg(1, '2026-01-02T00:00:00.000Z')], verdicts: { h1: { verdict: 'accepted', seq: 2, at: '2026-01-04T00:00:00.000Z' } } });
  seed('r-000000000d', { verdicts: { h1: { verdict: 'accepted', seq: 2, at: '2026-01-02T00:00:00.000Z' } }, rounds: [{ n: 2, createdAt: '2026-01-05T00:00:00.000Z', submittedAt: null }] });
  seed('r-000000000e', { submissions: [{ id: 's1', seq: 3, status: 'pending', composedAt: '2026-01-06T00:00:00.000Z', deliveredAt: null }] });
  seed('r-000000000f', { submissions: [{ id: 's1', seq: 3, status: 'delivered', composedAt: '2026-01-06T00:00:00.000Z', deliveredAt: '2026-01-07T00:00:00.000Z' }] });
  await migrateStore();
  const got = Object.fromEntries(stored().map((r) => [r.id.slice(-1), r.lastActivityAt.slice(0, 10)]));
  assert.deepEqual(got, { a: '2026-01-01', b: '2026-01-03', c: '2026-01-04', d: '2026-01-05', e: '2026-01-06', f: '2026-01-07' });
});

test('agentSeq is backfilled from agent messages only, 0 without any', async () => {
  // Invariant: backfill sets agentSeq to the max seq of non-human messages, else 0.
  const day = '2026-01-02T00:00:00.000Z';
  seed('r-000000000a', { messages: [msg(1, day, AGENT), msg(4, day, AGENT), msg(6, day)] });
  seed('r-000000000b', { messages: [msg(1, day), msg(2, day)] });
  seed('r-000000000c');
  await migrateStore();
  assert.deepEqual(stored().map((r) => [r.id.slice(-1), r.agentSeq]), [['a', 4], ['b', 0], ['c', 0]]);
});

test('migration is idempotent: a second run, or a review already in the current shape, writes nothing', async () => {
  // Invariant: backfill only fills missing fields, so a migrated or current review is not rewritten (rev unchanged).
  seed('r-000000000a', { messages: [msg(1, '2026-01-02T00:00:00.000Z', AGENT)] });
  seed('r-000000000b', { current: true, lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 7, lastViewedSeq: 0 });
  await migrateStore();
  const first = stored();
  assert.deepEqual(first.map((r) => r.rev), [4, 3]);
  assert.deepEqual([first[1].lastActivityAt, first[1].agentSeq], ['2026-02-01T00:00:00.000Z', 7]);
  const bytes = fs.readFileSync(fileOf('r-000000000a'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000a')), bytes);
  assert.deepEqual(stored().map((r) => r.rev), [4, 3]);
});

test('rounds and reviews that predate history-rewrite following get a null sync and followBlocked; existing ones are kept', async () => {
  // Invariant: roundSync and followBlockedField fill only what is missing (null = not made by following a rewrite, nothing blocked), and leave a stored sync record and a blocked follow as they are.
  const sync = { auto: true, baseRemapped: null, notFollowed: null, report: { hunks: { kept: 0, reset: 0, new: 0 }, threads: { moved: 0, drifted: 0, outdated: 0, dropped: 0 }, groups: { kept: 0, dropped: 0 } } };
  const blocked = { code: 'BASE_NOT_FORK_POINT', reason: 'x', headSha: 'f'.repeat(40) };
  seed('r-000000000a', { rounds: [{ n: 2, createdAt: '2026-01-02T00:00:00.000Z', submittedAt: null }] });
  seed('r-000000000b', { rounds: [{ n: 2, createdAt: '2026-01-02T00:00:00.000Z', submittedAt: null, sync }], followBlocked: blocked });
  await migrateStore();
  const [a, b] = stored();
  assert.deepEqual(a.rounds.map((r) => r.sync), [null, null]);
  assert.equal(a.followBlocked, null);
  assert.deepEqual(b.rounds.map((r) => r.sync), [null, sync]);
  assert.deepEqual(b.followBlocked, blocked);
  const revs = stored().map((r) => r.rev);
  await migrateStore();
  assert.deepEqual(stored().map((r) => r.rev), revs, 'a second run writes nothing');
});

test('a review that predates requestedBase gets its range base as opened; other kinds null; a set one is kept', async () => {
  // Invariant: requestedBaseField backfills requestedBase = target.base on range reviews (no base was ever remapped before rewrites were followed), null on other kinds, and leaves an existing value alone.
  seed('r-000000000a', { kind: 'range', target: { base: 'abc1234' } });
  seed('r-000000000b', { kind: 'commit', target: { sha: 'f'.repeat(40) } });
  seed('r-000000000c', { kind: 'range', target: { base: 'def5678' }, requestedBase: 'abc1234' });
  await migrateStore();
  assert.deepEqual(stored().map((r) => r.requestedBase), ['abc1234', null, 'abc1234']);
});

test('anchors and past anchors with no kind become lines anchors', async () => {
  // Invariant: anchorKinds sets kind 'lines' on every thread anchor and pastAnchors entry lacking one, and touches nothing else of them.
  const pos = (round) => ({ file: 'a.js', side: 'new', startLine: 2, endLine: 2, hunkId: null, round, linesHash: 'h', drifted: false });
  seed('r-000000000a', { threads: [
    { id: 't1', messages: [], anchor: { ...pos(2), lines: ['x'] }, pastAnchors: [pos(1)] },
    { id: 't2', messages: [], anchor: pos(1), pastAnchors: [] },
  ] });
  await migrateStore();
  const [review] = stored();
  assert.deepEqual(review.threads[0].anchor, { ...pos(2), lines: ['x'], kind: 'lines' });
  assert.deepEqual(review.threads[0].pastAnchors, [{ ...pos(1), kind: 'lines' }]);
  assert.deepEqual(review.threads[1].anchor, { ...pos(1), kind: 'lines' });
});

test('a review whose anchors all carry a kind, file and review anchors included, is not rewritten, nor is a migrated one', async () => {
  // Invariant: anchorKinds self-checks kind === undefined, so a second run (or a current review) leaves the file byte-identical.
  const kinds = [
    { id: 't1', messages: [], closed: null, anchor: { kind: 'file', file: 'a.js', round: 2 }, pastAnchors: [{ kind: 'file', file: 'b.js', round: 1 }] },
    { id: 't2', messages: [], closed: null, anchor: { kind: 'review', round: 1 }, pastAnchors: [] },
  ];
  seed('r-000000000a', { current: true, lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0, lastViewedSeq: 0, threads: kinds });
  seed('r-000000000b', { threads: [{ id: 't1', messages: [], anchor: { file: 'a.js', side: 'new', startLine: 1, endLine: 1, round: 1 }, pastAnchors: [] }] });
  const current = fs.readFileSync(fileOf('r-000000000a'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000a')), current);
  const migrated = fs.readFileSync(fileOf('r-000000000b'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000b')), migrated);
  assert.equal(stored()[1].threads[0].anchor.kind, 'lines');
});

test('an unparsable file is logged and left byte-identical; the other reviews are migrated', async (t) => {
  // Invariant: a file mutate cannot read is skipped through logSkipped ('not migrated'), never rewritten or removed, and does not stop the run.
  const errors = t.mock.method(console, 'error', () => {});
  seed('r-000000000a');
  fs.writeFileSync(fileOf('r-000000000b'), '{ broken');
  seed('r-000000000c');
  await migrateStore();
  assert.equal(fs.readFileSync(fileOf('r-000000000b'), 'utf8'), '{ broken');
  assert.ok(errors.mock.calls.some((c) => /review r-000000000b not migrated/.test(c.arguments[0])), 'logged');
  assert.deepEqual(stored().map((r) => [r.id, typeof r.lastActivityAt]), [['r-000000000a', 'string'], ['r-000000000c', 'string']]);
});

test('an unconfigured store is a silent no-op', async (t) => {
  // Invariant: STORE_UNCONFIGURED from storeRoot is swallowed, so startup never fails on it.
  const saved = process.env.CONDUCTOR_PLUGIN_DATA_DIR;
  delete process.env.CONDUCTOR_PLUGIN_DATA_DIR;
  t.after(() => { process.env.CONDUCTOR_PLUGIN_DATA_DIR = saved; });
  await migrateStore();
});

test('start() migrates the store before it serves', async (t) => {
  // Invariant: server.js start() awaits migrateStore before listen.
  seed('r-000000000a', { messages: [msg(2, '2026-01-02T00:00:00.000Z', AGENT)] });
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-migrate-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html>');
  const server = await start({ port: 0, distDir: dist });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dist, { recursive: true, force: true }); });
  const review = JSON.parse(fs.readFileSync(fileOf('r-000000000a'), 'utf8'));
  assert.deepEqual([review.lastActivityAt, review.agentSeq], ['2026-01-02T00:00:00.000Z', 2]);
});

test('a review from before groups gains the missing group fields and round-kind submissions; a second run writes nothing', async () => {
  // Invariant: groupFields and submissionKinds fill only what is missing, so values already there survive and a second run leaves every file byte-identical.
  const sub = { id: 's1', seq: 3, status: 'delivered', composedAt: '2026-01-06T00:00:00.000Z', deliveredAt: '2026-01-07T00:00:00.000Z' };
  seed('r-000000000a', { legacy: true, lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0, submissions: [sub, { ...sub, id: 's2', kind: 'guide' }] });
  seed('r-000000000b', { legacy: true, lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0, groups: [{ id: 'g1' }], nextGroup: 2 });
  const retired = [{ id: 'g9', order: 1, title: 't', description: 'd', hunkIds: ['h'], verdict: null, reason: 'refresh', retiredIn: 1 }];
  seed('r-000000000c', { lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0, groups: [{ id: 'g1' }], retiredGroups: retired, nextGroup: 10, sinceProposal: { dropped: 2, newHunkIds: ['h'] } });
  await migrateStore();
  const [a, b, c] = stored();
  assert.deepEqual([c.groups, c.retiredGroups, c.nextGroup, c.sinceProposal], [[{ id: 'g1' }], retired, 10, { dropped: 2, newHunkIds: ['h'] }], 'non-empty group state survives');
  assert.deepEqual([a.groups, a.retiredGroups, a.nextGroup, a.sinceProposal], [[], [], 1, { dropped: 0, newHunkIds: [] }]);
  assert.deepEqual(a.submissions.map((x) => x.kind), ['round', 'guide']);
  assert.deepEqual([b.groups, b.nextGroup], [[{ id: 'g1' }], 2], 'present fields are untouched');
  assert.deepEqual([b.retiredGroups, b.sinceProposal], [[], { dropped: 0, newHunkIds: [] }], 'absent ones are filled');
  const ids = ['r-000000000a', 'r-000000000b', 'r-000000000c'];
  const bytes = ids.map((id) => fs.readFileSync(fileOf(id)));
  await migrateStore();
  assert.deepEqual(ids.map((id) => fs.readFileSync(fileOf(id))), bytes);
});

test('a review stored before `author` existed gains author null; a named author survives; a second run writes nothing', async () => {
  // Invariant: authorField fills only an absent author (with null), so a named author is kept and a migrated review is byte-identical on a second run.
  seed('r-000000000a', { noAuthor: true, lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0 });
  seed('r-000000000b', { author: 's-named', lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0 });
  await migrateStore();
  assert.deepEqual(stored().map((r) => r.author), [null, 's-named']);
  const bytes = fs.readFileSync(fileOf('r-000000000a'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000a')), bytes);
});

test('lastViewedSeq is backfilled as the review seq when the human has seen it, else 0, and an existing marker is kept', async () => {
  // Invariant: the step sets seenByHuman ? seq : 0 only where the field is undefined; a second run writes nothing.
  seed('r-000000000a', { seenByHuman: true });
  seed('r-000000000b', { seenByHuman: false });
  seed('r-000000000c', { seenByHuman: true, lastViewedSeq: 2 });
  await migrateStore();
  assert.deepEqual(stored().map((r) => [r.id.slice(-1), r.lastViewedSeq]), [['a', 9], ['b', 0], ['c', 2]]);
  const bytes = fs.readFileSync(fileOf('r-000000000a'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000a')), bytes);
});

test('rounds gain a null hunkIds and reviews an empty viewedFiles; stored values are kept and a second run writes nothing', async () => {
  // Invariant: roundHunkIds and viewedFilesField fill only what is undefined (existing ids and marks survive), so a second run is byte-identical.
  seed('r-000000000a', { rounds: [{ n: 2, createdAt: '2026-01-02T00:00:00.000Z', submittedAt: null, hunkIds: ['h1', 'h2'] }] });
  seed('r-000000000b', { viewedFiles: { 'a.js': ['h1'] } });
  await migrateStore();
  const [a, b] = stored();
  assert.deepEqual(a.rounds.map((r) => r.hunkIds), [null, ['h1', 'h2']]);
  assert.deepEqual([a.viewedFiles, b.viewedFiles, b.rounds[0].hunkIds], [{}, { 'a.js': ['h1'] }, null]);
  const bytes = fs.readFileSync(fileOf('r-000000000a'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000a')), bytes);
});

test('threads gain closed: an outdated thread with a resolution carries it, any other gets null; a second run writes nothing', async () => {
  // Invariant: closedField writes only where `closed` is undefined; carriedClose (resolution's author and seq, thread disposition) applies only to an outdated thread that has a resolution.
  const resolution = { by: AGENT, seq: 4 };
  const thread = (id, extra) => ({ id, status: 'open', resolution: null, disposition: null, messages: [msg(1, '2026-01-01T00:00:00.000Z')], ...extra });
  seed('r-000000000a', { current: true, lastActivityAt: '2026-02-01T00:00:00.000Z', agentSeq: 0 });
  const file = JSON.parse(fs.readFileSync(fileOf('r-000000000a'), 'utf8'));
  file.threads = [
    thread('t1', { status: 'outdated', resolution, disposition: 'fixed' }),
    thread('t2', { status: 'outdated' }),
    thread('t3', { status: 'resolved', resolution, disposition: 'fixed' }),
    thread('t4'),
    thread('t5', { status: 'outdated', closed: { by: HUMAN, seq: 7, disposition: null } }),
  ];
  fs.writeFileSync(fileOf('r-000000000a'), JSON.stringify(file));
  await migrateStore();
  const [a] = stored();
  assert.deepEqual(a.threads.map((t) => t.closed), [{ by: AGENT, seq: 4, disposition: 'fixed' }, null, null, null, { by: HUMAN, seq: 7, disposition: null }]);
  const bytes = fs.readFileSync(fileOf('r-000000000a'));
  await migrateStore();
  assert.deepEqual(fs.readFileSync(fileOf('r-000000000a')), bytes);
});
