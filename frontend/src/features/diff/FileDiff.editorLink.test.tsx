import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { POLL_MS } from '@/state/live';
import type { ReviewCtx } from '@/state/reviewContext';
import { resetResources } from '@/state/resource';
import type { CheckoutInfo, DiffFile } from '@/lib/types';
import { installBridge } from '@/test/fakeBridge';
import { diffFile, hunk, lines, refusal, review } from '@/test/fixtures';
import { renderDiff } from '@/test/renderCtx';
import { stubFetch } from '@/test/stubFetch';
import { FileDiff } from './FileDiff';

const HEAD = 'a'.repeat(40);
const OTHER = 'c'.repeat(40);
const LINK = /^Open .*in editor$/;
const checkout = (over: Partial<CheckoutInfo> = {}): { checkout: CheckoutInfo } =>
  ({ checkout: { project: 'app', worktree: 'feature', path: '/work/app', branch: 'feature', headSha: HEAD, dirty: false, exists: true, ...over } });
/** Lines 2–3 added, so exact and near differ in text. */
const range = (over = {}) => hunk({ lines: lines('c1 a2 a3 c4'), ...over });
const show = (file: Partial<DiffFile> = {}, over: Partial<ReviewCtx> = {}) => {
  history.replaceState(null, '', '?file=src%2Fa.ts');
  return renderDiff(<FileDiff />, diffFile({ path: 'src/a.ts', hunks: [range()], ...file }), over);
};
const serve = (answer: unknown = checkout()) => {
  installBridge();
  return stubFetch({ 'GET api/checkout': answer });
};
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const texts = () => screen.queryAllByRole('link', { name: LINK }).map((a) => a.textContent);
/** The links' texts once the checkout read has settled. */
const settled = async (file?: Partial<DiffFile>, over?: Partial<ReviewCtx>) => {
  show(file, over);
  await flush();
  return texts();
};
const EXACT = ['Open L2–3'];
const NEAR = ['Open near L2'];

afterEach(() => vi.useRealTimers());

// Invariant: without cc's bridge there is no link and no request for one.
test('standalone shows no link and reads no checkout', async () => {
  const net = stubFetch({});
  expect(await settled()).toEqual([]);
  expect(net.count('GET api/checkout')).toBe(0);
});

// Invariant: exact only when the checkout holds the shown head with nothing uncommitted.
test('the same clean head is exact; another head, a dirty tree or a failed read is near', async () => {
  const cases: [string, unknown, string[]][] = [
    ['clean', checkout(), EXACT],
    ['other head', checkout({ headSha: OTHER }), NEAR],
    ['dirty', checkout({ dirty: true }), NEAR],
    ['failed', refusal('CONDUCTOR_UNAVAILABLE', 502), NEAR],
  ];
  for (const [name, answer, want] of cases) {
    resetResources();
    serve(answer);
    const view = show();
    await flush();
    expect(texts(), name).toEqual(want);
    view.unmount();
  }
});

// Invariant: exactness comes from the checkout, not from `headMoved`, which a commit review never sets.
test('a commit review of an older commit is near', async () => {
  serve(checkout({ headSha: OTHER }));
  expect(await settled({}, { review: review({ kind: 'commit', headSha: HEAD, headMoved: false }) })).toEqual(NEAR);
});

// Invariant: an uncommitted review shows the working tree the editor opens.
test('an uncommitted review is exact whatever the checkout says', async () => {
  serve(checkout({ headSha: OTHER, dirty: true }));
  expect(await settled({}, { review: review({ kind: 'uncommitted' }) })).toEqual(EXACT);
});

// Invariant: a removed checkout has no file to open.
test('no link when the checkout is gone', async () => {
  serve();
  expect(await settled({}, { review: review({ checkoutGone: true }) })).toEqual([]);
  resetResources();
  serve(checkout({ exists: false }));
  expect(await settled()).toEqual([]);
});

// Invariant: each read-only view keeps the link and compares the checkout against the head that view shows.
test('commit filter, past round and comparison compare against their own head', async () => {
  const rounds = [1, 2].map((n) => ({ n, headSha: n === 1 ? OTHER : HEAD, baseSha: 'b', createdAt: '', submittedAt: null, sync: null }));
  const views: [string, Partial<ReviewCtx>][] = [
    ['commit filter', { commit: OTHER, readOnly: true }],
    ['past round', { rounds, round: 1, pastView: true, readOnly: true }],
    ['comparison', { rounds, compare: { to: 1 } as ReviewCtx['compare'], pastView: true, readOnly: true }],
  ];
  for (const [name, over] of views) {
    for (const [head, want] of [[OTHER, EXACT], [HEAD, NEAR]] as const) {
      resetResources();
      serve(checkout({ headSha: head }));
      const view = show({}, over);
      await flush();
      expect(texts(), `${name}, checkout at ${head[0]}`).toEqual(want);
      view.unmount();
    }
  }
});

// Invariant: closing a review does not take the link away.
test('a closed review shows the link', async () => {
  serve();
  expect(await settled({}, { review: review({ status: 'closed' }) })).toEqual(EXACT);
});

// Invariant: an accepted hunk keeps its link, outside its summary button (a link cannot nest in a button).
test('a collapsed hunk has its link beside the summary button', async () => {
  serve();
  show({ hunks: [range({ verdict: 'accepted' })] });
  await flush();
  const button = screen.getByRole('button', { name: /accepted$/ });
  expect(within(button).queryByRole('link')).toBeNull();
  expect(screen.getByRole('link', { name: 'Open L2–3 of src/a.ts in editor' })).toBeTruthy();
});

// Invariant: every file that is not deleted can be opened, with or without text to show.
test('a binary file and a rename-only file open the file; a deleted file has no link', async () => {
  serve();
  const fileHunks: DiffFile['hunks'] = [{ id: 'f1', kind: 'file', lines: [], verdict: 'pending' }];
  for (const over of [{ binary: true }, { tooLarge: true }, { status: 'renamed' as const, oldPath: 'src/b.ts' }]) {
    const view = show({ ...over, hunks: fileHunks });
    await flush();
    expect(texts(), JSON.stringify(over)).toEqual(['Open in editor']);
    view.unmount();
  }
  expect(await settled({ status: 'deleted', binary: true, hunks: fileHunks })).toEqual([]);
  expect(await settled({ status: 'deleted' })).toEqual([]);
});

// Invariant: exact does not outlive a commit made while the review is open, and costs one request per poll, not per hunk.
test('the checkout is polled once however many hunks are shown, and a moved head turns exact into near', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let head = HEAD;
  const net = serve(() => checkout({ headSha: head }));
  show({ hunks: [range(), range({ id: 'h2' }), range({ id: 'h3' })] });
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(texts()).toEqual([...EXACT, ...EXACT, ...EXACT]);
  const before = net.count('GET api/checkout');
  head = OTHER;
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(net.count('GET api/checkout')).toBe(before + 1);
  expect(texts()).toEqual([...NEAR, ...NEAR, ...NEAR]);
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(net.count('GET api/checkout')).toBe(before + 2);
});

// Invariant: a link that was exact is not left so by a later read that fails, and recovers with the next good one.
test('a refused poll turns exact into near, and the next good one turns it back', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let refused = false;
  serve(() => (refused ? refusal('CONDUCTOR_UNAVAILABLE', 502) : checkout()));
  show();
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(texts()).toEqual(EXACT);
  refused = true;
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(texts()).toEqual(NEAR);
  refused = false;
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(texts()).toEqual(EXACT);
});

// Invariant: a worktree or project cc no longer knows has no file to open, whether or not it was read before.
test('a checkout refused as unknown has no link', async () => {
  for (const code of ['CHECKOUT_UNKNOWN', 'PROJECT_UNKNOWN']) {
    vi.useFakeTimers({ now: 1_000_000 });
    resetResources();
    let removed = false;
    serve(() => (removed ? refusal(code, 404) : checkout()));
    const view = show();
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(texts(), code).toEqual(EXACT);
    removed = true;
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    expect(texts(), code).toEqual([]);
    view.unmount();
    resetResources();
    serve(() => refusal(code, 404));
    const first = show();
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(texts(), `${code} on the first read`).toEqual([]);
    first.unmount();
    vi.useRealTimers();
  }
});

// Invariant: a review already known to have lost its checkout reads and polls nothing.
test('a gone checkout is not polled', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const net = serve();
  // Without setChip, Add to prompt reads no checkout either, so every read counted would be the links'.
  window.ccBridge!.setChip = undefined;
  show({}, { review: review({ checkoutGone: true }) });
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 2));
  expect(net.count('GET api/checkout')).toBe(0);
});

// Invariant: a commit filter too short to compare with the checkout's sha is never taken as exact.
test('an abbreviated commit filter is near', async () => {
  serve();
  expect(await settled({}, { commit: HEAD.slice(0, 7), readOnly: true })).toEqual(NEAR);
});
