import { useCallback } from 'react';
import { ApiError } from '@/lib/api';
import { getBridge } from '@/lib/bridge';
import { shownHeadSha } from '@/lib/codeGit';
import { useCheckout } from './checkout';
import { usePolling } from './live';
import { useReviewCtx } from './reviewContext';

/** `GET /checkout` refusals that say cc no longer has the checkout: there is no file to open. */
const GONE_CODES = new Set(['PROJECT_UNKNOWN', 'CHECKOUT_UNKNOWN']);

/**
 * How the checkout's files relate to the code shown, for editor links: `exact` (they hold it), `near` (they may not:
 * another HEAD, uncommitted changes, or the checkout is not known), or null for no link (no cc bridge, or the checkout or
 * its project is gone). Not `review.headMoved`, which is always false on a commit review.
 */
export function useEditorPlace(): 'exact' | 'near' | null {
  const ctx = useReviewCtx();
  const { review } = ctx;
  const bridge = !!getBridge();
  // An uncommitted review shows the working tree itself, so it needs no checkout read.
  const uncommitted = review.kind === 'uncommitted';
  const checkout = useCheckout(bridge && !uncommitted && !review.checkoutGone ? review.project : undefined, review.worktree);
  if (!bridge || review.checkoutGone) return null;
  if (uncommitted) return 'exact';
  const co = checkout.data?.checkout;
  if (co?.exists === false) return null;
  if (checkout.error instanceof ApiError && GONE_CODES.has(checkout.error.code ?? '')) return null;
  // A failed refetch keeps the old data, which may no longer be true.
  if (!co || checkout.error) return 'near';
  return !co.dirty && co.headSha === shownHeadSha(ctx) ? 'exact' : 'near';
}

/** Re-reads the checkout `useEditorPlace` reads, so `exact` does not outlive a commit or an edit. Call once per view, never per hunk. */
export function useWatchCheckout(): void {
  const { review } = useReviewCtx();
  const enabled = !!getBridge() && review.kind !== 'uncommitted' && !review.checkoutGone;
  const { reload, loadedAt } = useCheckout(enabled ? review.project : undefined, review.worktree);
  usePolling(useCallback(() => reload({ join: true }), [reload]), enabled, loadedAt);
}
