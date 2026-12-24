import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { Row } from '@/lib/diffRows';
import type { DiffFile } from '@/lib/types';
import { isWhitespaceOnly } from '@/lib/whitespace';
import { EditorLink } from './EditorLink';
import { HunkBar } from './HunkBar';

/**
 * A hunk's header row. Collapsed (an accepted hunk, or a whitespace-only one under Ignore whitespace): one summary
 * button that expands it, no verdict bar.
 * Expanded and `toggleable`: the usual header with a collapse button.
 * The editor link sits at the right (a sibling of the summary button: a link cannot nest in one). On a narrow screen a
 * collapsed row keeps the button's full content width, so the link drops to its own row before the header text is cut.
 */
export function HunkHeader({ row, file, toggleable, onToggle }: { row: Extract<Row, { kind: 'hunk' }>; file: DiffFile; toggleable: boolean; onToggle: (open: boolean) => void }) {
  const { hunk } = row;
  if (row.collapsed && hunk.kind === 'text') {
    return (
      <div className="sticky left-0 flex flex-wrap items-center gap-x-2 gap-y-1 border-y bg-muted/50 px-3 py-1 font-sans md:flex-nowrap">
        <Button variant="ghost" aria-expanded={false} className="h-auto min-w-0 flex-auto justify-start gap-2 overflow-hidden" onClick={() => onToggle(true)}>
          <ChevronRightIcon />
          <span className="min-w-0 flex-1 truncate text-left font-mono text-xs text-muted-foreground">{hunk.header}</span>
          {isWhitespaceOnly(hunk) && <Badge variant="secondary">whitespace only</Badge>}
          {hunk.verdict === 'accepted' && <Badge variant="success">accepted</Badge>}
        </Button>
        <EditorLink file={file} hunk={hunk} />
      </div>
    );
  }
  const text = hunk.kind === 'text' && <p className="min-w-0 flex-1 basis-48 font-mono text-xs wrap-anywhere text-muted-foreground">{hunk.header}</p>;
  return (
    <div className="sticky left-0 border-y bg-muted/50 px-3 py-1 font-sans">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {hunk.kind === 'text' && toggleable ? (
          // The chevron and the header wrap as one, so only the link moves to a second line.
          <div className="flex min-w-0 flex-1 basis-48 items-center gap-1">
            <Button variant="ghost" size="icon-sm" className="size-6" aria-expanded aria-label="Collapse hunk" onClick={() => onToggle(false)}><ChevronDownIcon /></Button>
            {text}
          </div>
        ) : text}
        <EditorLink file={file} hunk={hunk} />
      </div>
      <HunkBar hunk={hunk} file={file} commentable={hunk.kind === 'text'} />
    </div>
  );
}
