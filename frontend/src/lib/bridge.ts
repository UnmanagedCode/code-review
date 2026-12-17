import { useSyncExternalStore } from 'react';

export interface BridgeSession { sessionId: string; project: string; worktree: string | null }
export type BridgeResult = { ok: true } | { ok: false; code: string };
export interface CcBridge {
  session: BridgeSession | null | undefined;
  onSession(fn: (s: BridgeSession | null) => void): () => void;
  openSession(sessionId: string): Promise<BridgeResult>;
  sendPrompt(sessionId: string, text: string): Promise<BridgeResult>;
  /** Absent on a cc that predates context chips. */
  setChip?(sessionId: string, chip: { title: string; data: string }): Promise<BridgeResult>;
}
declare global { interface Window { ccBridge?: CcBridge } }

/** Read on each call, never cached: the bridge is absent standalone and appears only when embedded. */
export const getBridge = (): CcBridge | undefined => window.ccBridge;

export type SendOutcome = BridgeResult | { timedOut: true };

/** `sendPrompt` with our own deadline: a frame that reloads mid-call loses cc's reply. */
export function sendPromptWithin(bridge: CcBridge, sessionId: string, text: string, ms: number): Promise<SendOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    bridge.sendPrompt(sessionId, text).then(
      (r) => { clearTimeout(timer); resolve(r); },
      () => { clearTimeout(timer); resolve({ ok: false, code: 'HOST_ERROR' }); },
    );
  });
}

/** Longer than cc's own 10 s chip timeout, so cc's refusal wins when it answers at all. */
export const SET_CHIP_TIMEOUT_MS = 15_000;

/** Whether this cc takes context chips: read per call, like the bridge itself. */
export const canSetChip = (): boolean => typeof getBridge()?.setChip === 'function';

/**
 * `setChip` with a deadline: a page that navigates mid-call never gets cc's reply, so an answer later than `ms` is `TIMEOUT`.
 * Never rejects: a call that throws, rejects, or answers anything but `{ok: boolean}` is `HOST_ERROR`.
 */
export async function setChipWithin(bridge: CcBridge, sessionId: string, chip: { title: string; data: string }, ms: number): Promise<BridgeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<BridgeResult>((resolve) => { timer = setTimeout(() => resolve({ ok: false, code: 'TIMEOUT' }), ms); });
  try {
    const r: unknown = await Promise.race([Promise.resolve().then(() => bridge.setChip!(sessionId, chip)), deadline]);
    if (!r || typeof r !== 'object' || typeof (r as BridgeResult).ok !== 'boolean') return { ok: false, code: 'HOST_ERROR' };
    const res = r as BridgeResult;
    return res.ok ? { ok: true } : { ok: false, code: typeof res.code === 'string' ? res.code : 'HOST_ERROR' };
  } catch {
    return { ok: false, code: 'HOST_ERROR' };
  } finally {
    clearTimeout(timer);
  }
}

function subscribe(onChange: () => void): () => void {
  return getBridge()?.onSession(onChange) ?? (() => {});
}
/** The active cc session: undefined until cc answers (or without a bridge), null when none is selected. */
export function useBridgeSession(): BridgeSession | null | undefined {
  return useSyncExternalStore(subscribe, () => getBridge()?.session);
}
