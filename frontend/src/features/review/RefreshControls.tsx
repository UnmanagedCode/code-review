import { GitBranchIcon, RefreshCwIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { BaseRemap, NotFollowed, ReviewSummary } from '@/lib/types';
import { useReviewAdmin } from '@/state/admin';
import { useReviewCtx } from '@/state/reviewContext';
import { dismissSyncNotice, useSyncNoticeDismissed } from '@/state/syncNotices';
import { Spinner } from '@/features/common/States';

const short = (sha: string) => sha.slice(0, 7);
const baseOf = (review: ReviewSummary) => (review.target as { base?: string }).base ?? '';
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What became of the base over a history rewrite, as one sentence; null when it is a branch (it moves by itself). */
function baseText(baseRemapped: BaseRemap | null, notFollowed: NotFollowed | null): string | null {
  if (baseRemapped) return `Base ${short(baseRemapped.from)} → ${short(baseRemapped.to)}.`;
  if (notFollowed) return `Base kept: the range includes upstream changes — ${notFollowed.reason}.`;
  return null;
}

/** The current round came from following a history rewrite (a sync or rebase): what moved, until dismissed for this round. */
function SyncedNotice({ review }: { review: ReviewSummary }) {
  const s = review.synced!;
  const dismissed = useSyncNoticeDismissed(review.id, s.round);
  if (dismissed) return null;
  const base = baseText(s.baseRemapped, s.notFollowed);
  return (
    <Alert variant={s.notFollowed ? 'warning' : 'info'} className="mx-3 mt-3 w-auto" aria-label="Branch synced">
      {s.notFollowed ? <TriangleAlertIcon /> : <GitBranchIcon />}
      <AlertTitle className="line-clamp-none pr-7">Branch synced — moved to round {s.round}</AlertTitle>
      <AlertDescription>
        <span>
          {`Hunks ${s.hunks.kept} kept, ${s.hunks.reset} reset, ${s.hunks.new} new; threads ${s.threads.moved} moved, ${s.threads.drifted} drifted, ${s.threads.outdated} outdated.`}
          {base && <> {base}</>}
        </span>
      </AlertDescription>
      <Button size="icon-sm" variant="ghost" className="absolute top-2 right-2" aria-label="Dismiss sync notice" onClick={() => dismissSyncNotice(review.id, s.round)}><XIcon /></Button>
    </Alert>
  );
}

/**
 * The refresh cue (range: HEAD-moved banner, or the blocked-follow banner; uncommitted: a button), the synced notice and the
 * last refresh's outcome. Commit reviews, past-round views and comparisons have no refresh and no sync notice.
 */
export function RefreshControls() {
  const { review, pastView } = useReviewCtx();
  const admin = useReviewAdmin();
  const r = admin.report;
  const canRefresh = review.status === 'open' && !review.checkoutGone && !pastView;
  const button = (
    <Button size="sm" variant="outline" disabled={admin.refreshing} onClick={admin.refresh}>
      {admin.refreshing ? <Spinner /> : <RefreshCwIcon />}Refresh
    </Button>
  );
  const blocked = review.kind === 'range' && canRefresh ? review.followBlocked : null;
  return (
    <>
      {!pastView && review.synced?.round === review.round && <SyncedNotice review={review} />}
      {blocked && (
        <Alert variant="warning" className="mx-3 mt-3 w-auto" aria-label="Sync not followed">
          <TriangleAlertIcon />
          <AlertTitle className="line-clamp-none">History was rewritten (sync/rebase), but this review can’t follow it</AlertTitle>
          <AlertDescription>
            {blocked.code === 'DIFF_TOO_LARGE'
              // A Refresh would plan and diff the same history and refuse the same way: no button, nothing to promise.
              ? <span>The rewritten history is too large to read. The review tries again when the branch moves.</span>
              : <>
                <span>{sentence(blocked.reason)}. Refresh keeps base {short(baseOf(review))}, so the range will include upstream changes.</span>
                {button}
              </>}
          </AlertDescription>
        </Alert>
      )}
      {review.kind === 'range' && review.headMoved && canRefresh && !blocked && (
        <Alert variant="info" className="mx-3 mt-3 w-auto">
          <AlertDescription className="flex-row flex-wrap items-center"><span>HEAD moved — Refresh available</span>{button}</AlertDescription>
        </Alert>
      )}
      {review.kind === 'uncommitted' && canRefresh && <div className="flex justify-end px-3 pt-3">{button}</div>}
      {r && (
        <Alert className="mx-3 mt-3 w-auto" aria-label="Refresh result">
          <AlertDescription className="flex-row items-center">
            <span className="flex-1">
              {r.unchanged
                ? `No changes; still round ${r.round}`
                : `Round ${r.round}: hunks ${r.hunks!.kept} kept, ${r.hunks!.reset} reset, ${r.hunks!.new} new; threads ${r.threads!.moved} moved, ${r.threads!.drifted} drifted, ${r.threads!.outdated} outdated, ${r.threads!.dropped} dropped${r.groups && r.groups.kept + r.groups.dropped > 0 ? `; groups ${r.groups.kept} kept, ${r.groups.dropped} dropped` : ''}`}
            </span>
            <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onClick={admin.dismissReport}><XIcon /></Button>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
