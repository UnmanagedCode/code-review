import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { agent, groupAnchor, guideGroup, guideView, message, refusal, review, thread, linesAnchor } from '@/test/fixtures';
import { navigate, parseRoute } from '@/lib/route';
import type { LinesAnchor } from '@/lib/types';
import { installResizeObserver } from '@/test/fakeResizeObserver';
import { renderInReview } from '@/test/renderCtx';
import { ReviewProvider } from '@/test/reviewProvider';
import { stubFetch } from '@/test/stubFetch';
import { SETTLE_MS } from './keepInView';
import { ThreadCard } from './ThreadCard';

const patchBody = (net: ReturnType<typeof stubFetch>) => net.calls.find((c) => c.method === 'PATCH')?.body;

test('author, reviewer and conductor badges come from the frozen author.role, with the session label', () => {
  const t = thread({ messages: [
    message({ id: 1, author: agent('s-a', 'author') }), message({ id: 2, author: agent('s-r', 'reviewer') }), message({ id: 3, author: agent('s-c', 'conductor') }),
  ] });
  renderInReview(<ThreadCard thread={t} />, { sessions: [{ sessionId: 's-a', project: 'app', worktree: null, label: 'Builder', status: 'idle', live: true, conductor: false, conducted: false, attached: true }] });
  for (const role of ['author', 'reviewer', 'conductor']) expect(screen.getAllByText(role).length).toBeGreaterThan(0);
  expect(screen.getByText('Builder')).toBeTruthy();
  expect(screen.getByText('s-r')).toBeTruthy();
});

test('resolving a finding sends a disposition; a non-finding sends none', async () => {
  const net = stubFetch({ 'PATCH api/reviews/r-1/threads/t-1': { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } } });
  const user = userEvent.setup();
  const { unmount } = renderInReview(<ThreadCard thread={thread({ kind: 'finding', severity: 'major' })} />);
  await user.click(screen.getByRole('button', { name: 'Resolve as dismissed' }));
  await waitFor(() => expect(patchBody(net)).toEqual({ status: 'resolved', disposition: 'dismissed' }));
  unmount();
  const net2 = stubFetch({ 'PATCH api/reviews/r-1/threads/t-1': { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } } });
  renderInReview(<ThreadCard thread={thread()} />);
  await user.click(screen.getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(patchBody(net2)).toEqual({ status: 'resolved' }));
});

test('a resolved thread offers Reopen', async () => {
  const net = stubFetch({ 'PATCH api/reviews/r-1/threads/t-1': { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } } });
  renderInReview(<ThreadCard thread={thread({ status: 'resolved' })} />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Reopen' }));
  await waitFor(() => expect(patchBody(net)).toEqual({ status: 'open' }));
});

// Invariant: an unclosed outdated thread offers Close (never Resolve or Reopen), keeps its reply box, and says where it was.
test('an outdated thread offers Close, not Resolve, keeps a reply box, and says where it was', () => {
  renderInReview(<ThreadCard thread={thread({ status: 'outdated', anchor: linesAnchor({ startLine: 10, endLine: 14, round: 2 }) })} />);
  expect(screen.getByText('outdated · was L10–L14 (new) at round 2')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Resolve|Reopen/ })).toBeNull();
  expect(screen.getByLabelText('Reply')).toBeTruthy();
});

// Invariant: closing or reopening an outdated thread PATCHes {closed} (a finding adds its disposition), never {status}.
test('Close on an outdated thread sends closed, not status', async () => {
  const user = userEvent.setup();
  const reply = { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } };
  const bodies: unknown[] = [];
  for (const [t, label] of [
    [thread({ status: 'outdated' }), 'Close'],
    [thread({ status: 'outdated', kind: 'finding', severity: 'major' }), 'Close as fixed'],
    [thread({ status: 'outdated', closed: { by: { kind: 'human' }, disposition: null } }), 'Reopen'],
  ] as const) {
    const net = stubFetch({ 'PATCH api/reviews/r-1/threads/t-1': reply });
    const { unmount } = renderInReview(<ThreadCard thread={t} />);
    await user.click(screen.getByRole('button', { name: label }));
    await waitFor(() => expect(patchBody(net)).toBeTruthy());
    bodies.push(patchBody(net));
    unmount();
  }
  expect(bodies).toEqual([{ closed: true }, { closed: true, disposition: 'fixed' }, { closed: false }]);
});

// Invariant: an agent's proposal on an unclosed outdated thread shows the closing banner; once closed, no banner.
test('an agent\'s proposal on an unclosed outdated thread shows the closing banner; a closed one shows none', () => {
  const { unmount } = renderInReview(<ThreadCard thread={thread({ status: 'outdated', resolveProposed: true })} />);
  expect(screen.getByText('An agent proposes closing this outdated thread.')).toBeTruthy();
  unmount();
  renderInReview(<ThreadCard thread={thread({ status: 'outdated', resolveProposed: true, closed: { by: { kind: 'human' }, disposition: null } })} />);
  expect(screen.queryByText(/An agent proposes/)).toBeNull();
});

test('resolveProposed shows a banner and a proposing message is badged', () => {
  renderInReview(<ThreadCard thread={thread({ resolveProposed: true, messages: [message({ author: agent(), proposeResolve: true })] })} />);
  expect(screen.getByText('An agent proposes resolving this thread.')).toBeTruthy();
  expect(screen.getByText('proposes resolution')).toBeTruthy();
});

// Invariant: an unsent reply survives the card remounting (the store is keyed by review and thread), and a sent one is cleared.
test('a reply draft survives a remount and is cleared once sent', async () => {
  const net = stubFetch({ 'POST api/reviews/r-1/threads/t-1/messages': { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } } });
  const user = userEvent.setup();
  const first = renderInReview(<ThreadCard thread={thread()} />);
  await user.type(screen.getByLabelText('Reply'), 'wip');
  first.unmount();
  const other = renderInReview(<ThreadCard thread={thread({ id: 't-2' })} />);
  expect(screen.getByLabelText<HTMLTextAreaElement>('Reply').value).toBe('');
  other.unmount();
  const second = renderInReview(<ThreadCard thread={thread()} />);
  expect(screen.getByLabelText<HTMLTextAreaElement>('Reply').value).toBe('wip');
  await user.click(screen.getByRole('button', { name: 'Reply' }));
  await waitFor(() => expect(net.count('POST api/reviews/r-1/threads/t-1/messages')).toBe(1));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>('Reply').value).toBe(''));
  second.unmount();
  renderInReview(<ThreadCard thread={thread()} />);
  expect(screen.getByLabelText<HTMLTextAreaElement>('Reply').value).toBe('');
});

test('a drifted anchor is flagged', () => {
  renderInReview(<ThreadCard thread={thread({ anchor: linesAnchor({ drifted: true }) })} />);
  expect(screen.getByText('re-anchored by context')).toBeTruthy();
});

test('a reply refused THREAD_DROPPED shows the dropped message', async () => {
  const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
  stubFetch({ 'POST api/reviews/r-1/threads/t-1/messages': refusal('THREAD_DROPPED') });
  const user = userEvent.setup();
  const { value } = renderInReview(<ThreadCard thread={thread()} dropped />);
  expect(screen.getByText('dropped: its lines changed')).toBeTruthy();
  await user.type(screen.getByLabelText('Reply'), 'hi');
  await user.click(screen.getByRole('button', { name: 'Reply' }));
  await waitFor(() => expect(error).toHaveBeenCalledWith('Its lines changed, so the thread was dropped'));
  expect(value.reload).toHaveBeenCalled();
});

test('focusing an unread thread through the route marks just that thread read', async () => {
  history.replaceState(null, '', '?thread=t-1');
  const net = stubFetch({ 'POST api/reviews/r-1/read': { review: review() } });
  renderInReview(<ThreadCard thread={thread({ unread: 2 })} />);
  await waitFor(() => expect(net.calls.map((c) => c.body)).toEqual([{ threadId: 't-1' }]));
});

test('a thread that is not focused is not marked read', () => {
  const net = stubFetch({ 'POST api/reviews/r-1/read': { review: review() } });
  renderInReview(<ThreadCard thread={thread({ unread: 2 })} />);
  expect(net.calls).toEqual([]);
});

test('a round view says how many later replies it hides, and nothing when there are none', () => {
  const { unmount } = renderInReview(<ThreadCard thread={thread({ laterMessages: 2 })} />, { round: 1, readOnly: true });
  expect(screen.getByText(/2 later replies/)).toBeTruthy();
  unmount();
  renderInReview(<ThreadCard thread={thread({ laterMessages: 0 })} />, { round: 1, readOnly: true });
  expect(screen.queryByText(/later repl/)).toBeNull();
});

test('focusing a thread in a round view posts no read mark and offers no reply', async () => {
  history.replaceState(null, '', '?round=1&thread=t-1');
  const net = stubFetch({});
  renderInReview(<ThreadCard thread={thread({ unread: 0 })} />, { round: 1, readOnly: true });
  await waitFor(() => expect(screen.getByRole('article')).toBeTruthy());
  expect(net.calls).toEqual([]);
  expect(screen.queryByLabelText('Reply')).toBeNull();
});

// Invariant: thread cards render message bodies through the markdown renderer.
test('a message body renders as markdown', () => {
  renderInReview(<ThreadCard thread={thread({ messages: [message({ body: '**bold** and `x`' })] })} />);
  const card = screen.getByRole('article');
  expect(within(card).getByText('bold').tagName).toBe('STRONG');
  expect(within(card).getByText('x').tagName).toBe('CODE');
});

// Invariant: Reply and the thread's status controls render together in one action group, for every status variant.
test.each([
  ['an open comment', thread(), ['Resolve']],
  ['an open finding', thread({ kind: 'finding', severity: 'major' }), ['Resolve as fixed', 'Resolve as dismissed']],
  ['a resolved thread', thread({ status: 'resolved' }), ['Reopen']],
  ['an outdated thread', thread({ status: 'outdated' }), ['Close']],
  ['an outdated finding', thread({ status: 'outdated', kind: 'finding', severity: 'major' }), ['Close as fixed', 'Close as dismissed']],
  ['a closed outdated thread', thread({ status: 'outdated', closed: { by: { kind: 'human' }, disposition: null } }), ['Reopen']],
])('Reply and the status controls share one Thread actions group: %s', (_name, t, controls) => {
  renderInReview(<ThreadCard thread={t} />);
  const group = screen.getByRole('group', { name: 'Thread actions' });
  expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([...controls, 'Reply']);
});

// Invariant: a status control inside the reply form never submits it, so a typed draft is neither posted nor cleared.
test('Resolve inside the reply form does not submit the draft', async () => {
  const net = stubFetch({ 'PATCH api/reviews/r-1/threads/t-1': { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } }, 'POST api/reviews/r-1/threads/t-1/messages': { thread: thread(), fileSig: { path: 'src/a.ts', sig: 's-2' } } });
  const user = userEvent.setup();
  renderInReview(<ThreadCard thread={thread()} />);
  await user.type(screen.getByLabelText('Reply'), 'wip');
  await user.click(screen.getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(patchBody(net)).toEqual({ status: 'resolved' }));
  expect(net.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['PATCH /api/reviews/r-1/threads/t-1']);
  expect(screen.getByLabelText<HTMLTextAreaElement>('Reply').value).toBe('wip');
});

const cited = (round: number) => thread({ messages: [message({ round, body: 'see src/a.ts#L3', citations: [{ raw: 'src/a.ts#L3', path: 'src/a.ts', startLine: 3, endLine: 3 }] })] });

// Invariant: in a comparison a citation is read at its message's round: it opens that round's view, leaving the comparison.
test('in a comparison a citation link leaves it for the round view of the message\'s round', async () => {
  history.replaceState(null, '', '?review=r-1&compare=1..3&file=b.ts');
  renderInReview(<ThreadCard thread={cited(1)} />, { compare: { from: 1, to: 3 }, readOnly: true });
  await userEvent.setup().click(screen.getByRole('link', { name: 'src/a.ts#L3' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', round: '1', file: 'src/a.ts', side: 'new', lines: '3' });
});

// Invariant: outside a comparison a citation link keeps the current view and only opens the cited lines.
test('outside a comparison a citation link adds no round', async () => {
  history.replaceState(null, '', '?review=r-1&file=b.ts');
  renderInReview(<ThreadCard thread={cited(1)} />);
  await userEvent.setup().click(screen.getByRole('link', { name: 'src/a.ts#L3' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/a.ts', side: 'new', lines: '3' });
});

const anchorAt = (over: Partial<LinesAnchor>) => linesAnchor(over);

// Invariant: Focus on a thread of another file opens that file at the thread, dropping the old file's side and lines
// (no `lines=` of its own: its range rail marks it).
test('Focus on a thread in another file opens that file at the thread', async () => {
  history.replaceState(null, '', '?review=r-1&file=src%2Fb.ts&lines=9&side=old');
  renderInReview(<ThreadCard thread={thread({ anchor: anchorAt({ startLine: 3, endLine: 4 }) })} />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Focus' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/a.ts', side: 'new', thread: 't-1' });
});

// Invariant: Focus within the open file only marks the thread focused; the file position is left alone.
test('Focus on a thread in the open file only adds the thread to the route', async () => {
  history.replaceState(null, '', '?review=r-1&file=src%2Fa.ts&lines=9');
  renderInReview(<ThreadCard thread={thread()} />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Focus' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/a.ts', lines: '9', thread: 't-1' });
});

const outdatedAt = (side: 'old' | 'new') => thread({ status: 'outdated', anchor: anchorAt({ side, startLine: 10, endLine: 14, round: 2 }) });

// Invariant: an outdated thread's place is the comparison of its last located round with the next, at its old lines
// (`lines=` stays: the excerpt fallback reads it);
// commit= and round= are cleared because commit beats compare.
test.each(['src/a.ts · L10–L14 (new)', 'Focus'])('%s on an outdated thread opens comparison R..R+1 at its old lines', async (name) => {
  history.replaceState(null, '', '?review=r-1&round=1&commit=abc');
  renderInReview(<ThreadCard thread={outdatedAt('new')} showLocation />);
  await userEvent.setup().click(screen.getByRole('button', { name }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', compare: '2..3', file: 'src/a.ts', side: 'old', lines: '10-14', thread: 't-1' });
});

// Invariant: a base-side anchor has no place in a comparison, so it opens round R's own view instead.
test('an outdated base-side thread opens its round view', async () => {
  history.replaceState(null, '', '?review=r-1&compare=1..3&commit=abc');
  renderInReview(<ThreadCard thread={outdatedAt('old')} showLocation />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'src/a.ts · L10–L14 (old)' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', round: '2', file: 'src/a.ts', side: 'old', lines: '10-14', thread: 't-1' });
});

const ranged = (over: Partial<ReturnType<typeof thread>> = {}) => thread({ ...over, anchor: linesAnchor({ startLine: 3, endLine: 5 }) });

// Invariant: a live card names the lines it is anchored to, with their side.
test('a live card names its range', () => {
  renderInReview(<ThreadCard thread={ranged()} />);
  expect(screen.getByText('L3–L5 (new)')).toBeTruthy();
});

// Invariant: with a location link the link itself carries the range, so the card names it once.
test('the location link names the file and the range, with no second label', () => {
  renderInReview(<ThreadCard thread={ranged()} showLocation />);
  expect(screen.getByRole('button', { name: 'src/a.ts · L3–L5 (new)' })).toBeTruthy();
  expect(screen.queryByText('L3–L5 (new)')).toBeNull();
});

// Invariant: a thread's location link focuses the thread and sets no `lines=`, clearing a stale citation target, so
// no row wash is painted for a thread (its range is marked in the gutter).
test('the location link focuses the thread without a lines target', async () => {
  history.replaceState(null, '', '?review=r-1&file=b.ts&lines=9');
  renderInReview(<ThreadCard thread={ranged()} showLocation />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'src/a.ts · L3–L5 (new)' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/a.ts', side: 'new', thread: 't-1' });
});

// Invariant: an outdated card names its last range only in its "was …" line, never as a live range.
test('an outdated card shows no live range label', () => {
  renderInReview(<ThreadCard thread={ranged({ status: 'outdated' })} />);
  expect(screen.getByText('outdated · was L3–L5 (new) at round 1')).toBeTruthy();
  expect(screen.queryByText('L3–L5 (new)')).toBeNull();
});

// Invariant: in a comparison the side is a round, so the card leaves naming the range to the comparison note.
test('in a comparison the card shows no side label', () => {
  renderInReview(<ThreadCard thread={ranged()} note={<p>round 2 L3–L5</p>} />, { compare: { from: 1, to: 2 }, readOnly: true });
  expect(screen.queryByText('L3–L5 (new)')).toBeNull();
  expect(screen.getByText('round 2 L3–L5')).toBeTruthy();
});

// Invariant: a location link is navigation, so it always names its anchor's range: two outdated threads in one file get
// distinguishable link names (each its last located range, as its "was …" line says).
test('two outdated threads in one file have distinguishable location links', () => {
  renderInReview(<>
    <ThreadCard thread={thread({ id: 't-1', status: 'outdated', anchor: anchorAt({ startLine: 3, endLine: 3 }) })} showLocation />
    <ThreadCard thread={thread({ id: 't-2', status: 'outdated', anchor: anchorAt({ startLine: 10, endLine: 14 }) })} showLocation />
  </>);
  expect(screen.getByRole('button', { name: 'src/a.ts · L3 (new)' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'src/a.ts · L10–L14 (new)' })).toBeTruthy();
});

// Invariant: in a comparison a copy's side is a round's head, so its link names the round, as the comparison note does.
test('in a comparison the location link names the copy\'s round and lines', () => {
  const copy = (placement: 'from' | 'to', n: number) => ({ ...thread({ id: `t-${placement}`, anchor: anchorAt({ side: placement === 'from' ? 'old' : 'new', startLine: n, endLine: n + 2 }) }), placement, outdatedIn: null });
  renderInReview(<><ThreadCard thread={copy('from', 3)} showLocation /><ThreadCard thread={copy('to', 5)} showLocation /></>, { compare: { from: 1, to: 2 }, readOnly: true });
  expect(screen.getByRole('button', { name: 'src/a.ts · round 1 L3–L5' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'src/a.ts · round 2 L5–L7' })).toBeTruthy();
});

// ---- file and review threads ----

// Invariant: a card names a file thread's place as the whole file and a review thread's as the review, never as lines.
test.each([
  [{ kind: 'file', file: 'src/a.ts', round: 1 }, 'Whole file', 'src/a.ts · Whole file'],
  [{ kind: 'review', round: 1 }, 'Review', 'Review'],
] as const)('a card on %o names its place', (anchor, label, link) => {
  const { unmount } = renderInReview(<ThreadCard thread={thread({ anchor })} />);
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByRole('article').textContent).not.toMatch(/undefined|L\d/);
  unmount();
  renderInReview(<ThreadCard thread={thread({ anchor })} showLocation />);
  expect(screen.getByRole('button', { name: link })).toBeTruthy();
});

// Invariant: Focus on a file thread opens its file at the thread with no side or lines.
test('Focus on a file thread in another file opens that file at the thread, with no side or lines', async () => {
  history.replaceState(null, '', '?review=r-1&file=src%2Fb.ts&lines=9&side=old');
  renderInReview(<ThreadCard thread={thread({ anchor: { kind: 'file', file: 'src/a.ts', round: 1 } })} />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Focus' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/a.ts', thread: 't-1' });
});

// Invariant: Focus on a review thread opens the Threads pane at it and leaves the open file alone.
test('Focus on a review thread opens the Threads pane at the thread and keeps the open file', async () => {
  history.replaceState(null, '', '?review=r-1&file=src%2Fb.ts&lines=9');
  renderInReview(<ThreadCard thread={thread({ anchor: { kind: 'review', round: 1 } })} />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Focus' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/b.ts', lines: '9', thread: 't-1', view: 'threads' });
});

// Invariant: an outdated file thread says its file left the diff, and its link opens the round it last sat in.
test('an outdated file thread links to the round view it last sat in', async () => {
  history.replaceState(null, '', '?review=r-1&compare=1..2&commit=abc1234');
  renderInReview(<ThreadCard thread={thread({ status: 'outdated', anchor: { kind: 'file', file: 'src/a.ts', round: 2 } })} showLocation />);
  expect(screen.getByText('outdated · its file left the diff after round 2')).toBeTruthy();
  await userEvent.setup().click(screen.getByRole('button', { name: 'src/a.ts · Whole file' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', file: 'src/a.ts', thread: 't-1', round: '2' });
});

// Invariant: a group thread's place leaves every read-only view and the open file for its Guided step, whatever its status.
test('a group thread\'s Focus route clears file, side, lines, round, compare and commit and opens its Guided step', async () => {
  history.replaceState(null, '', '?review=r-1&file=src%2Fa.ts&side=old&lines=3&round=1&compare=1..2&commit=abc1234&view=history&thread=t-0');
  const t = thread({ id: 't-4', status: 'outdated', anchor: groupAnchor({ groupId: 'g2' }) });
  renderInReview(<ThreadCard thread={t} />, { guide: guideView({ groups: [guideGroup({ id: 'g2' })] }) });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Focus' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', view: 'guided', step: 'g2', thread: 't-4' });
});

// Invariant: the card reads the effective pane tab: on the default Guided tab (no view) at its step, Focus only marks the thread and writes no view.
test('a group thread at the open step on the default Guided tab: Focus does not jump', async () => {
  history.replaceState(null, '', '?review=r-1&step=g1');
  renderInReview(<ThreadCard thread={thread({ anchor: groupAnchor({ groupId: 'g1' }) })} />, { guide: guideView({ groups: [guideGroup({ id: 'g1' })] }), guidedDefault: true });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Focus' }));
  expect(parseRoute(location.search)).toEqual({ review: 'r-1', step: 'g1', thread: 't-1' });
});

// Invariant: a group thread's location link names its step and title (or marks it retired), never a bare id the guide can resolve.
test('a group thread\'s location link names its step and title, or "(retired)"', () => {
  const guide = guideView({ groups: [guideGroup({ id: 'g2', order: 1, title: 'Wire the thing' })], retired: [{ id: 'g5', title: 'Gone', retiredIn: 1, reason: 'refresh' }] });
  const { unmount } = renderInReview(<ThreadCard thread={thread({ anchor: groupAnchor({ groupId: 'g2' }) })} showLocation />, { guide });
  expect(screen.getByRole('button', { name: 'Step 1 · Wire the thing' })).toBeTruthy();
  unmount();
  renderInReview(<ThreadCard thread={thread({ status: 'outdated', anchor: groupAnchor({ groupId: 'g5' }) })} showLocation />, { guide });
  expect(screen.getByRole('button', { name: 'Gone (retired)' })).toBeTruthy();
});

// Invariant: a live card names whose move it is for awaiting-human, unsent and awaiting-agent; verify-resolution keeps its own
// "proposes resolution" banner instead of a second chip, and a thread with no state (every past or comparison view) shows none.
test('the state chip shows per state, never for verify-resolution or a null state', () => {
  const labels = { 'awaiting-human': 'Needs your reply', unsent: 'Will be sent', 'awaiting-agent': 'Waiting on agent' } as const;
  for (const [state, label] of Object.entries(labels)) {
    const { unmount } = renderInReview(<ThreadCard thread={thread({ state: state as keyof typeof labels })} />);
    expect(screen.getByText(label), state).toBeTruthy();
    unmount();
  }
  const { unmount } = renderInReview(<ThreadCard thread={thread({ state: 'verify-resolution', resolveProposed: true })} />);
  expect(screen.queryByText('Agent says fixed — verify')).toBeNull();
  expect(screen.getByText('An agent proposes resolving this thread.')).toBeTruthy();
  unmount();
  renderInReview(<ThreadCard thread={thread({ state: null })} />, { round: 1, readOnly: true });
  for (const label of Object.values(labels)) expect(screen.queryByText(label)).toBeNull();
});

describe('landing on the routed thread', () => {
  const arrive = (query = '?thread=t-1') => {
    history.replaceState(null, '', query);
    const observer = installResizeObserver();
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    /** How often a layout change after this point scrolls. */
    const scrollsOnResize = () => { scroll.mockClear(); observer.resize('all', 100); return scroll.mock.calls.length; };
    const observing = (el: Element) => observer.observed().some((o) => o.contains(el));
    return { scrollsOnResize, observing };
  };
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  // Invariant: a landing survives late layout changes.
  test('a resize after arrival scrolls the card again', () => {
    const { scrollsOnResize } = arrive();
    renderInReview(<ThreadCard thread={thread()} />);
    expect(scrollsOnResize()).toBeGreaterThan(0);
  });

  // Invariant: the user's own scroll is never overridden.
  test.each(['wheel', 'touchStart', 'pointerDown', 'keyDown'] as const)('after %s a resize does not scroll', (name) => {
    const { scrollsOnResize } = arrive();
    renderInReview(<ThreadCard thread={thread()} />);
    fireEvent[name](window);
    expect(scrollsOnResize()).toBe(0);
  });

  // Invariant: re-centring is bounded in time.
  test('once the settle time has passed a resize does not scroll', () => {
    vi.useFakeTimers();
    const { scrollsOnResize } = arrive();
    renderInReview(<ThreadCard thread={thread()} />);
    act(() => { vi.advanceTimersByTime(SETTLE_MS); });
    expect(scrollsOnResize()).toBe(0);
  });

  // Invariant: no observer outlives the arrival.
  test('when the route leaves the thread nothing of the card is observed', () => {
    const { observing } = arrive();
    renderInReview(<ThreadCard thread={thread()} />);
    const card = screen.getByRole('article');
    expect(observing(card)).toBe(true);
    act(() => navigate({ thread: undefined }));
    expect(observing(card)).toBe(false);
  });

  // Invariant: a hidden copy never drives the scroll.
  test('a card under a hidden panel is not observed', () => {
    const { observing } = arrive();
    renderInReview(<div hidden><ThreadCard thread={thread()} /></div>);
    expect(observing(screen.getByRole('article', { hidden: true }))).toBe(false);
  });

  // Invariant: a read mark never restarts the landing.
  test('a read mark after the user acted does not restart the landing', () => {
    const { scrollsOnResize } = arrive();
    stubFetch({ 'POST api/reviews/r-1/read': { review: review() } });
    const { value, rerender } = renderInReview(<ThreadCard thread={thread({ unread: 2 })} />);
    fireEvent.wheel(window);
    rerender(<ReviewProvider value={value}><ThreadCard thread={thread({ unread: 0 })} /></ReviewProvider>);
    expect(scrollsOnResize()).toBe(0);
  });

  // Invariant: the diff's cited lines keep priority over the card.
  test('in the diff with cited lines a resize does not scroll', () => {
    const { scrollsOnResize } = arrive('?thread=t-1&lines=3');
    renderInReview(<ThreadCard thread={thread()} inDiff />);
    expect(scrollsOnResize()).toBe(0);
  });
});
