import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test } from 'vitest';
import { review } from '@/test/fixtures';
import { renderInReview } from '@/test/renderCtx';
import { stubFetch } from '@/test/stubFetch';
import { resetSyncNotices } from '@/state/syncNotices';
import { RefreshControls } from './RefreshControls';

afterEach(() => resetSyncNotices());

test('the banner appears only for a range review whose HEAD moved', () => {
  const { unmount } = renderInReview(<RefreshControls />, { review: review({ headMoved: false }) });
  expect(screen.queryByText(/HEAD moved/)).toBeNull();
  unmount();
  renderInReview(<RefreshControls />, { review: review({ headMoved: true }) });
  expect(screen.getByText(/HEAD moved/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
});

test('commit reviews have no refresh control', () => {
  renderInReview(<RefreshControls />, { review: review({ kind: 'commit', headMoved: true }) });
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
});

test('uncommitted reviews get a Refresh button without a banner', () => {
  renderInReview(<RefreshControls />, { review: review({ kind: 'uncommitted' }) });
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
  expect(screen.queryByText(/HEAD moved/)).toBeNull();
});

test('the outcome lists hunks kept/reset/new and threads moved/drifted/outdated/dropped, then refetches', async () => {
  stubFetch({ 'POST api/reviews/r-1/refresh': { unchanged: false, round: 2, hunks: { kept: 3, reset: 1, new: 2 }, threads: { moved: 4, drifted: 1, outdated: 2, dropped: 0 } } });
  const { value } = renderInReview(<RefreshControls />, { review: review({ headMoved: true }) });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }));
  const report = await screen.findByLabelText('Refresh result');
  expect(report.textContent).toContain('Round 2: hunks 3 kept, 1 reset, 2 new; threads 4 moved, 1 drifted, 2 outdated, 0 dropped');
  await waitFor(() => expect(value.reload).toHaveBeenCalled());
  await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByLabelText('Refresh result')).toBeNull();
});

test('an unchanged refresh says so and names the round', async () => {
  stubFetch({ 'POST api/reviews/r-1/refresh': { unchanged: true, round: 1 } });
  renderInReview(<RefreshControls />, { review: review({ kind: 'uncommitted' }) });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }));
  expect((await screen.findByLabelText('Refresh result')).textContent).toContain('No changes; still round 1');
});

test('a past-round view has no refresh control, even with HEAD moved', () => {
  renderInReview(<RefreshControls />, { review: review({ headMoved: true }), round: 1, readOnly: true });
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
});

// Invariant: the report names the groups a refresh carried and dropped, and only when it touched any.
test.each([
  [{ kept: 2, dropped: 1 }, '; groups 2 kept, 1 dropped'],
  [{ kept: 0, dropped: 0 }, null],
])('a refresh with groups %j reads %j', async (groups, suffix) => {
  stubFetch({ 'POST api/reviews/r-1/refresh': { unchanged: false, round: 2, hunks: { kept: 3, reset: 1, new: 2 }, threads: { moved: 4, drifted: 1, outdated: 2, dropped: 0 }, groups } });
  renderInReview(<RefreshControls />, { review: review({ headMoved: true }) });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }));
  const text = (await screen.findByLabelText('Refresh result')).textContent!;
  if (suffix) expect(text).toContain(suffix); else expect(text).not.toContain('groups');
});

const counts = { hunks: { kept: 2, reset: 1, new: 0 }, threads: { moved: 3, drifted: 1, outdated: 1, dropped: 0 }, groups: { kept: 0, dropped: 0 } };
const synced = (over = {}) => ({ round: 2, auto: true, baseRemapped: null, notFollowed: null, ...counts, ...over });

// Invariant: a current round that came from following a rewrite shows the synced notice with its counts and the base remap; a past-round view does not.
test('the synced notice names the new round, the counts and a remapped base, and stays out of past views', () => {
  const rv = review({ round: 2, synced: synced({ baseRemapped: { from: 'a'.repeat(40), to: 'c'.repeat(40) } }) });
  const { unmount } = renderInReview(<RefreshControls />, { review: rv });
  const notice = screen.getByRole('alert', { name: 'Branch synced' });
  expect(notice.textContent).toContain('Branch synced — moved to round 2');
  expect(notice.textContent).toContain('Hunks 2 kept, 1 reset, 0 new; threads 3 moved, 1 drifted, 1 outdated.');
  expect(notice.textContent).toContain('Base aaaaaaa → ccccccc.');
  expect(notice.dataset.variant).toBe('info');
  unmount();
  renderInReview(<RefreshControls />, { review: rv, round: 1, readOnly: true });
  expect(screen.queryByRole('alert', { name: 'Branch synced' })).toBeNull();
});

// Invariant: the notice belongs to the round it describes: absent when the current round is not the synced one.
test('no synced notice for a round that did not come from a sync', () => {
  renderInReview(<RefreshControls />, { review: review({ round: 3, synced: null }) });
  expect(screen.queryByRole('alert', { name: 'Branch synced' })).toBeNull();
});

// Invariant: Dismiss hides the notice for that review and round (session-local), and a later synced round shows its own.
test('dismissing the synced notice hides it for that round only', async () => {
  const { unmount } = renderInReview(<RefreshControls />, { review: review({ round: 2, synced: synced() }) });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss sync notice' }));
  expect(screen.queryByRole('alert', { name: 'Branch synced' })).toBeNull();
  unmount();
  const again = renderInReview(<RefreshControls />, { review: review({ round: 2, synced: synced() }) });
  expect(screen.queryByRole('alert', { name: 'Branch synced' })).toBeNull();
  again.unmount();
  renderInReview(<RefreshControls />, { review: review({ round: 3, synced: synced({ round: 3 }) }) });
  expect(screen.getByRole('alert', { name: 'Branch synced' })).toBeTruthy();
});

// Invariant: a round synced with its base kept is a warning (not the info notice) that says the range includes upstream changes, and why.
test('a synced round whose base was not followed explains that the range includes upstream changes', () => {
  renderInReview(<RefreshControls />, { review: review({ round: 2, synced: synced({ auto: false, notFollowed: { code: 'BASE_NOT_FORK_POINT', reason: 'base is an upstream commit' } }) }) });
  const notice = screen.getByRole('alert', { name: 'Branch synced' });
  expect(notice.textContent).toContain('Base kept: the range includes upstream changes — base is an upstream commit.');
  expect(notice.dataset.variant).toBe('warning');
});

// Invariant: a blocked follow replaces the HEAD-moved cue with a banner giving the reason, the base a refresh keeps, and Refresh.
test('a blocked follow shows its banner with the reason and Refresh, instead of the HEAD-moved cue', () => {
  const rv = review({ headMoved: true, target: { base: 'd'.repeat(40) }, followBlocked: { code: 'BASE_COMMIT_REWRITTEN', reason: 'base commit ddddddd has no unique counterpart', headSha: 'e'.repeat(40) } });
  renderInReview(<RefreshControls />, { review: rv });
  const banner = screen.getByRole('alert', { name: 'Sync not followed' });
  expect(banner.dataset.variant).toBe('warning');
  expect(banner.textContent).toContain('Base commit ddddddd has no unique counterpart.');
  expect(banner.textContent).toContain('Refresh keeps base ddddddd');
  expect(within(banner).getByRole('button', { name: 'Refresh' })).toBeTruthy();
  expect(screen.queryByText(/HEAD moved/)).toBeNull();
});

// Invariant: the blocked banner is a refresh cue: none on a closed review or in a past-round view.
test('no blocked banner where there is no refresh', () => {
  const followBlocked = { code: 'BASE_NOT_FORK_POINT' as const, reason: 'x', headSha: 'e'.repeat(40) };
  const { unmount } = renderInReview(<RefreshControls />, { review: review({ status: 'closed', followBlocked }) });
  expect(screen.queryByRole('alert', { name: 'Sync not followed' })).toBeNull();
  unmount();
  renderInReview(<RefreshControls />, { review: review({ followBlocked }), round: 1, readOnly: true });
  expect(screen.queryByRole('alert', { name: 'Sync not followed' })).toBeNull();
});

// Invariant: a follow blocked because the rewritten history is too large offers no Refresh (it would refuse the same way) and
// promises no kept base: it says the history is too large and that the review retries when the branch moves.
test('a too-large blocked follow says it retries when the branch moves, with no Refresh and no kept-base promise', () => {
  const rv = review({ headMoved: true, target: { base: 'main' }, followBlocked: { code: 'DIFF_TOO_LARGE', reason: 'the rewritten history is too large to read: output exceeds the size limit', headSha: 'e'.repeat(40) } });
  renderInReview(<RefreshControls />, { review: rv });
  const banner = screen.getByRole('alert', { name: 'Sync not followed' });
  expect(banner.dataset.variant).toBe('warning');
  expect(banner.textContent).toContain('The rewritten history is too large to read. The review tries again when the branch moves.');
  expect(banner.textContent).not.toContain('Refresh keeps base');
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  expect(screen.queryByText(/HEAD moved/)).toBeNull();
});
