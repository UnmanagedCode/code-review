import { useSyncExternalStore } from 'react';

/**
 * Dismissed "branch synced" notices, session-local and keyed by review and round outside any component (like
 * `clearedGroups.ts`): a dismissal holds for that round only, so the next synced round shows its notice again.
 */
const dismissed = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
const key = (reviewId: string, round: number) => `${reviewId}\0${round}`;

export function dismissSyncNotice(reviewId: string, round: number): void {
  if (dismissed.has(key(reviewId, round))) return;
  dismissed.add(key(reviewId, round));
  version++;
  listeners.forEach((l) => l());
}
export function resetSyncNotices(): void { dismissed.clear(); version++; listeners.forEach((l) => l()); }

export function useSyncNoticeDismissed(reviewId: string, round: number): boolean {
  useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn); }, () => version);
  return dismissed.has(key(reviewId, round));
}
