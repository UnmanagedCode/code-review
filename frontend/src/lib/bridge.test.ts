import { renderHook, act } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { installBridge } from '@/test/fakeBridge';
import { canSetChip, getBridge, sendPromptWithin, setChipWithin, useBridgeSession } from './bridge';

test('without a bridge nothing is returned and the session hook is undefined', () => {
  expect(getBridge()).toBeUndefined();
  expect(renderHook(() => useBridgeSession()).result.current).toBeUndefined();
});

test('the bridge is read on each call, so one installed later is seen', () => {
  expect(getBridge()).toBeUndefined();
  const b = installBridge();
  expect(getBridge()).toBe(b);
});

test('useBridgeSession follows onSession emissions', () => {
  const b = installBridge();
  const { result } = renderHook(() => useBridgeSession());
  expect(result.current).toBeUndefined();
  act(() => b.emit({ sessionId: 's', project: 'app', worktree: null }));
  expect(result.current).toEqual({ sessionId: 's', project: 'app', worktree: null });
});

test('sendPromptWithin passes the bridge result through', async () => {
  const b = installBridge();
  b.sendPrompt.mockResolvedValue({ ok: false, code: 'SESSION_NOT_READY' });
  await expect(sendPromptWithin(b, 's', 'hi', 1000)).resolves.toEqual({ ok: false, code: 'SESSION_NOT_READY' });
  expect(b.sendPrompt).toHaveBeenCalledWith('s', 'hi');
});

test('sendPromptWithin reports a timeout when cc never answers', async () => {
  vi.useFakeTimers();
  const b = installBridge();
  b.sendPrompt.mockReturnValue(new Promise(() => {}));
  const p = sendPromptWithin(b, 's', 'hi', 25000);
  await vi.advanceTimersByTimeAsync(25000);
  await expect(p).resolves.toEqual({ timedOut: true });
});

test('sendPromptWithin maps a rejected sendPrompt to HOST_ERROR', async () => {
  const b = installBridge();
  b.sendPrompt.mockRejectedValue(new Error('frame gone'));
  await expect(sendPromptWithin(b, 's', 'hi', 1000)).resolves.toEqual({ ok: false, code: 'HOST_ERROR' });
});

const chip = { title: 'a.ts:1', data: 'x' };

// Invariant: a refusal from cc reaches the caller unchanged, so the toast can name it.
test('setChipWithin passes a refusal through', async () => {
  const b = installBridge();
  b.setChip.mockResolvedValue({ ok: false, code: 'VIEW_ONLY' });
  await expect(setChipWithin(b, 's', chip, 1000)).resolves.toEqual({ ok: false, code: 'VIEW_ONLY' });
  expect(b.setChip).toHaveBeenCalledWith('s', chip);
});

// Invariant: a cc reply lost to a reloading frame becomes TIMEOUT rather than a hang.
test('setChipWithin answers TIMEOUT when cc never does', async () => {
  vi.useFakeTimers();
  const b = installBridge();
  b.setChip.mockReturnValue(new Promise(() => {}));
  const p = setChipWithin(b, 's', chip, 15000);
  await vi.advanceTimersByTimeAsync(15000);
  await expect(p).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
});

// Invariant: setChipWithin never rejects: a throw, a rejection and a malformed reply are all HOST_ERROR.
test('setChipWithin maps a throw, a rejection and a malformed reply to HOST_ERROR', async () => {
  const b = installBridge();
  b.setChip.mockImplementation(() => { throw new Error('sync'); });
  await expect(setChipWithin(b, 's', chip, 1000)).resolves.toEqual({ ok: false, code: 'HOST_ERROR' });
  b.setChip.mockRejectedValue(new Error('frame gone'));
  await expect(setChipWithin(b, 's', chip, 1000)).resolves.toEqual({ ok: false, code: 'HOST_ERROR' });
  b.setChip.mockResolvedValue('nope' as never);
  await expect(setChipWithin(b, 's', chip, 1000)).resolves.toEqual({ ok: false, code: 'HOST_ERROR' });
});

// Invariant: chips are offered only where cc can take one: no bridge, or a bridge from an older cc, means no.
test('canSetChip needs a bridge that has setChip', () => {
  expect(canSetChip()).toBe(false);
  const b = installBridge();
  expect(canSetChip()).toBe(true);
  delete (b as { setChip?: unknown }).setChip;
  expect(canSetChip()).toBe(false);
});
