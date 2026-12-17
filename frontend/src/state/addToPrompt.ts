import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { canSetChip, getBridge, SET_CHIP_TIMEOUT_MS, setChipWithin } from '@/lib/bridge';
import { buildChip, type ChipSource } from '@/lib/chip';
import { languageFor } from '@/lib/highlight';
import { chipMessage, messageFor } from '@/lib/refusals';
import { useCheckout } from './checkout';
import { useReviewCtx } from './reviewContext';

/**
 * Add code to the recipient session's composer as a cc context chip. Null without a cc that takes chips (standalone, or an
 * older cc), so callers render no action. `add` reports every outcome as a toast; it never fails silently.
 */
export function useAddToPrompt(): { busy: boolean; add: (src: () => ChipSource) => Promise<void> } | null {
  const { review, sessions } = useReviewCtx();
  const available = canSetChip();
  // Shared and cached per checkout; while it loads or fails the chip names the repo-relative path, and its link still works.
  const root = useCheckout(available ? review.project : undefined, review.worktree).data?.checkout.path ?? null;
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  if (!available) return null;

  /** `source` is a thunk so a selection whose lines aren't loaded surfaces as a toast, not a throw in a click handler. */
  const add = async (source: () => ChipSource) => {
    if (inFlight.current) return;
    if (!review.recipient) { toast.error(messageFor('NO_RECIPIENT')); return; }
    inFlight.current = true;
    setBusy(true);
    try {
      let chip;
      try {
        const src = source();
        chip = buildChip({ reviewId: review.id, project: review.project, worktree: review.worktree, kind: review.kind, headSha: review.headSha, baseSha: review.baseSha, root }, src, languageFor(src.file.path) ?? '');
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
        return;
      }
      const r = await setChipWithin(getBridge()!, review.recipient, chip, SET_CHIP_TIMEOUT_MS);
      if (r.ok) toast.success(`Added to ${sessions.find((s) => s.sessionId === review.recipient)?.label || review.recipient}’s prompt`);
      else toast.error(chipMessage(r.code));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { busy, add };
}
