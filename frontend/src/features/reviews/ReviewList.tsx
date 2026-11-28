import { PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { navigate } from '@/lib/route';
import { useReviewList } from '@/state/reviewList';
import { Empty, ErrorState, Loading } from '@/features/common/States';
import { ReviewRow } from './ReviewRow';

const EMPTY_TITLE: Record<string, string> = { open: 'No open reviews', closed: 'No closed reviews', all: 'No reviews yet' };

/** Reviews of the chosen checkout, or of every checkout of the project. */
export function ReviewList({ project, worktree }: { project: string; worktree: string | undefined }) {
  const [scope, setScope] = useState<'checkout' | 'project'>('checkout');
  const [status, setStatus] = useState('open');
  const list = useReviewList(project, scope === 'checkout' ? (worktree ?? '') : undefined, status);
  return (
    <section aria-label="Reviews" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <label className="sr-only" htmlFor="rl-scope">Scope</label>
        <NativeSelect size="sm" id="rl-scope" value={scope} onChange={(e) => setScope(e.target.value as 'checkout' | 'project')}>
          <option value="checkout">This checkout</option>
          <option value="project">All checkouts</option>
        </NativeSelect>
        <label className="sr-only" htmlFor="rl-status">Status</label>
        <NativeSelect size="sm" id="rl-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </NativeSelect>
      </div>
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {list.loading && !list.data ? <Loading label="Loading reviews" />
          : list.error && !list.data ? <ErrorState error={list.error} onRetry={list.reload} />
            : list.data && list.data.reviews.length === 0 ? <Empty title={EMPTY_TITLE[status] ?? 'No reviews yet'}>Start one with “New review”.</Empty>
              : <ul>{list.data?.reviews.map((r) => <ReviewRow key={r.id} review={r} showWorktree={scope === 'project'} />)}</ul>}
      </div>
      <div className="shrink-0 border-t p-3">
        <Button size="sm" className="w-full" onClick={() => navigate({ view: 'new' })}><PlusIcon />New review</Button>
      </div>
    </section>
  );
}
