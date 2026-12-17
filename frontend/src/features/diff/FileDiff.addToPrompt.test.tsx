import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { beforeEach, expect, test, vi } from 'vitest';
import { chipMessage } from '@/lib/refusals';
import { installBridge } from '@/test/fakeBridge';
import { diffFile, review } from '@/test/fixtures';
import { renderDiff } from '@/test/renderCtx';
import { stubFetch } from '@/test/stubFetch';
import { FileDiff } from './FileDiff';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const checkout = { checkout: { project: 'app', worktree: 'feature', path: '/work/app', branch: null, headSha: null, dirty: false, exists: true }, forkPoints: [], worktrees: [] };
beforeEach(() => { stubFetch({ 'GET api/checkout': checkout }); });

// Rows: c1 c2 (del d3) (add a3) c4 → new lines c1 c2 a3 c4, old lines c1 c2 d3 c4.
const show = (over = {}) => { history.replaceState(null, '', '?file=src%2Fa.ts'); return renderDiff(<FileDiff />, diffFile(), over); };
const cell = (side: string, n: number) => document.querySelector<HTMLElement>(`[data-cell="${side}:${n}"]`)!;
// A touch tap pair leaves the toolbar (no composer), the one way to reach it without the keyboard.
const toolbar = () => {
  fireEvent.pointerDown(cell('new', 2), { button: 0, pointerType: 'touch' });
  fireEvent.pointerDown(cell('new', 3), { button: 0, pointerType: 'touch' });
  fireEvent.pointerUp(window);
  return within(screen.getByRole('toolbar', { name: 'Selection' }));
};
const mouseComposer = () => {
  fireEvent.pointerDown(cell('new', 2), { button: 0, buttons: 1, pointerType: 'mouse' });
  fireEvent.pointerEnter(cell('new', 3), { buttons: 1, pointerType: 'mouse' });
  fireEvent.pointerUp(window);
  return within(screen.getByRole('form', { name: /^Comment on / }));
};
const addName = { name: 'Add to prompt' };

// Invariant: standalone (no bridge) and under an older cc (bridge without setChip) the action exists nowhere, so there is no dead button.
test.each([['no bridge', () => {}], ['a bridge without setChip', () => { delete (installBridge() as { setChip?: unknown }).setChip; }]])('%s: Add to prompt is absent from toolbar, composer and hunk bar', (_n, setup) => {
  setup();
  show();
  expect(screen.queryByRole('button', addName)).toBeNull();
  expect(toolbar().getByRole('button', { name: 'Comment' })).toBeTruthy();
  expect(screen.queryByRole('button', addName)).toBeNull();
  fireEvent.pointerDown(cell('new', 2), { button: 0, pointerType: 'touch' }); // clear
  mouseComposer();
  expect(screen.queryByRole('button', addName)).toBeNull();
});

// Invariant: the toolbar's Add to prompt sends the selected code to the review's recipient session and confirms with a toast.
test('toolbar: sends the selection to the recipient and confirms', async () => {
  const b = installBridge();
  show();
  await userEvent.setup().click(toolbar().getByRole('button', addName));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Added to s-author’s prompt'));
  expect(b.setChip).toHaveBeenCalledTimes(1);
  const [sid, chip] = b.setChip.mock.calls[0];
  expect(sid).toBe('s-author');
  expect(chip.title).toBe('a.ts:2-3');
  expect(chip.data).toContain('c2\na3');
});

// Invariant: a mouse release opens the composer straight away, bypassing the toolbar, so the composer must offer the same action.
test('mouse-release composer offers Add to prompt, sending the dragged range', async () => {
  const b = installBridge();
  show();
  await userEvent.setup().click(mouseComposer().getByRole('button', addName));
  await waitFor(() => expect(b.setChip).toHaveBeenCalledTimes(1));
  expect(b.setChip.mock.calls[0][1].title).toBe('a.ts:2-3');
});

// Invariant: a text hunk's bar sends the whole hunk, identified by its id so the agent can fetch it.
test('hunk bar sends the hunk with its id', async () => {
  const b = installBridge();
  show();
  await userEvent.setup().click(screen.getByRole('button', addName));
  await waitFor(() => expect(b.setChip).toHaveBeenCalledTimes(1));
  expect(b.setChip.mock.calls[0][1].data).toContain('(h:h1)');
});

// Invariant: a refusal is never silent: the human sees cc's reason as an error toast.
test('a VIEW_ONLY refusal toasts its message', async () => {
  installBridge().setChip.mockResolvedValue({ ok: false, code: 'VIEW_ONLY' });
  show();
  await userEvent.setup().click(screen.getByRole('button', addName));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(chipMessage('VIEW_ONLY')));
  expect(toast.success).not.toHaveBeenCalled();
});

// Invariant: with no recipient there is nowhere to send, so nothing is sent and the human is told.
test('no recipient: error toast and no bridge call', async () => {
  const b = installBridge();
  show({ review: review({ recipient: null }) });
  await userEvent.setup().click(screen.getByRole('button', addName));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Pick a recipient session first'));
  expect(b.setChip).not.toHaveBeenCalled();
});
