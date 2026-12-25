import { editorLink } from '@/lib/editorLink';
import type { DiffFile, Hunk } from '@/lib/types';
import { useEditorPlace } from '@/state/editorPlace';
import { useReviewCtx } from '@/state/reviewContext';

/**
 * A hunk's jump to its lines in the user's editor, at the right of its row. A plain anchor: cc's bridge intercepts plain
 * clicks on `cc.internal`. Renders nothing without the bridge, for a deleted file or for a gone checkout.
 */
export function EditorLink({ file, hunk }: { file: DiffFile; hunk: Hunk }) {
  const { review } = useReviewCtx();
  const place = useEditorPlace();
  const link = place && editorLink(review, file, hunk, place === 'exact');
  if (!link) return null;
  // Foreground, not primary: the primary colour misses AA contrast here.
  // `-my-1 py-1`: a 24px hit area that takes no more height in the row than the text.
  return (
    <a href={link.href} aria-label={link.label} title={link.title} className="-my-1 ml-auto shrink-0 py-1 font-sans text-xs text-foreground underline underline-offset-2">
      {link.text}
    </a>
  );
}
