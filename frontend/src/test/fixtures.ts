import type { ActivityItem, Author, DiffFile, GroupAnchor, GuideGroup, GuideView, DiffLine, FileState, InboxItem, LinesAnchor, Message, ReviewSummary, TextHunk, Thread, ThreadDigest } from '@/lib/types';

export const HUMAN: Author = { kind: 'human' };
export const agent = (sessionId = 's-rev', role: 'author' | 'reviewer' | 'conductor' = 'reviewer'): Author => ({ kind: 'session', sessionId, role });

export const review = (over: Partial<ReviewSummary> = {}): ReviewSummary => ({
  id: 'r-1', project: 'app', worktree: 'feature', branch: 'feature', kind: 'range', target: {}, label: 'main…feature', title: null,
  status: 'open', recipient: 's-author', author: null, recipientRole: 'author', round: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
  headMoved: false, dirty: false, checkoutGone: false,
  counts: { files: 1, hunks: { pending: 1, accepted: 0, rejected: 0 }, threads: { open: 0, resolved: 0, outdated: 0 }, threadStates: { awaitingHuman: 0, verifyResolution: 0, unsent: 0, awaitingAgent: 0 } },
  unsent: false, seq: 1, lastViewedSeq: 1, mergeBlockers: 0, unread: 0, seenByHuman: true, rev: 1, createdAt: '2026-01-01T00:00:00Z', createdBy: HUMAN, lastSubmission: null, groups: null,
  followBlocked: null, synced: null,
  ...over,
});

export const fileState = (over: Partial<FileState> = {}): FileState => ({
  path: 'src/a.ts', oldPath: null, status: 'modified', binary: false, tooLarge: false, additions: 2, deletions: 1, hunks: 1,
  verdicts: { pending: 1, accepted: 0, rejected: 0 }, threads: { open: 0, resolved: 0, outdated: 0 }, unread: 0, submodule: null, submoduleNote: null, hunkIds: ['h1'], viewed: false, sig: 's-1', ...over,
});

export const lines = (spec: string): DiffLine[] => {
  // "c3 d4 a4" style: type letter + number; ctx/add use the number as new, ctx/del as old.
  const out: DiffLine[] = [];
  let o = 0, n = 0;
  for (const tok of spec.split(' ')) {
    const t = tok[0] === 'c' ? 'ctx' : tok[0] === 'a' ? 'add' : 'del';
    if (t !== 'add') o++;
    if (t !== 'del') n++;
    out.push({ t, old: t === 'add' ? null : o, new: t === 'del' ? null : n, text: `${tok}` });
  }
  return out;
};

export const hunk = (over: Partial<TextHunk> = {}): TextHunk => ({
  id: 'h1', kind: 'text', header: '@@ -1,4 +1,4 @@', oldStart: 1, oldLines: 4, newStart: 1, newLines: 4,
  lines: lines('c1 c2 d3 a3 c4'), verdict: 'pending', ...over,
});

export const diffFile = (over: Partial<DiffFile> = {}): DiffFile => {
  const { hunks: _h, threads: _t, ...rest } = fileState();
  return { ...rest, hunks: [hunk()], threads: [], lineCount: { old: 4, new: 4 }, ...over };
};

export const message = (over: Partial<Message> = {}): Message => ({ id: 1, author: HUMAN, body: 'hello', at: '2026-01-01T00:00:00Z', round: 1, citations: [], ...over });

export const linesAnchor = (over: Partial<LinesAnchor> = {}): LinesAnchor => ({
  kind: 'lines', file: 'src/a.ts', side: 'new', startLine: 3, endLine: 3, hunkId: 'h1', round: 1, drifted: false, ...over,
});

export const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 't-1', kind: 'comment', severity: null, status: 'open', state: null, disposition: null, resolveProposed: false, closed: null,
  anchor: linesAnchor(),
  openedBy: HUMAN, unread: 0, messages: [message()], ...over,
});

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
export const refusal = (code: string, status = 409, reason = 'because'): Response => json({ ok: false, code, reason }, status);

export const inboxItem = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'r-1', project: 'app', worktree: 'feature', branch: 'feature', kind: 'range', label: 'main…feature', title: '', round: 1,
  unread: 0, seenByHuman: true, lastActivityAt: '2026-01-01T00:00:00Z', turn: 'human', checkoutGone: false,
  recipient: 's-author', author: null, hunks: { pending: 0, accepted: 1, rejected: 0 }, groupsPending: 0,
  threadStates: { awaitingHuman: 0, verifyResolution: 0, unsent: 0, awaitingAgent: 0 }, unsent: false, newActivity: false, lastSubmission: null, lastAgentAction: null,
  bucket: 'nothing', reasons: [], staleReasons: [],
  ...over,
});

export const groupAnchor = (over: Partial<GroupAnchor> = {}): GroupAnchor => ({ kind: 'group', groupId: 'g1', round: 1, ...over });

export const guideGroup = (over: Partial<GuideGroup> = {}): GuideGroup => ({
  id: 'g1', order: 1, title: 'Group one', description: 'What this group does.', hunks: [{ id: 'h1', file: 'src/a.ts', verdict: 'pending' }],
  verdict: 'pending', proposedBy: agent('s-author', 'author'), threads: { open: 0, resolved: 0, outdated: 0 }, unread: 0, ...over,
});

export const guideView = (over: Partial<GuideView> = {}): GuideView => ({
  round: 1, groups: [guideGroup()], ungrouped: [], threads: [], retired: [],
  guideMe: { offered: false, noGroups: false, droppedGroups: 0, newUngrouped: 0 }, ...over,
});

export const threadDigest = (over: Partial<ThreadDigest> = {}): ThreadDigest => ({
  id: 't-1', kind: 'comment', severity: null, status: 'open', state: 'awaiting-human', anchor: linesAnchor(), openedBy: HUMAN, unread: 0,
  resolveProposed: false, messages: 1,
  first: { author: HUMAN, at: '2026-01-01T00:00:00Z', preview: 'hello' },
  last: { author: HUMAN, at: '2026-01-01T00:00:00Z', preview: 'hello', proposeResolve: false },
  ...over,
});

export const activityItem = (over: Partial<ActivityItem> = {}): ActivityItem => ({
  seq: 5, at: '2026-01-01T00:00:00Z', actor: agent('s-author', 'author'), event: 'replied',
  thread: { id: 't-1', kind: 'comment', severity: null, anchor: linesAnchor() }, ...over,
});
