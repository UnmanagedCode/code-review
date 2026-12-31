// Wire shapes from docs/protocol.md → Shapes.
export type Kind = 'range' | 'commit' | 'uncommitted';
export type ThreadKind = 'comment' | 'question' | 'suggestion' | 'finding';
export type Severity = 'blocker' | 'major' | 'minor' | 'nit';
export type Verdict = 'pending' | 'accepted' | 'rejected';
export type Side = 'old' | 'new';
export type Role = 'author' | 'reviewer' | 'conductor';

export type Author = { kind: 'human' } | { kind: 'session'; sessionId: string; role: Role };

export interface Citation { raw: string; path: string; startLine: number; endLine: number }
export interface Message { id: number | string; author: Author; body: string; at: string; round: number; proposeResolve?: boolean; citations: Citation[] }

/** Where a thread sits (`kind`): on lines (a hunk anchor is stored as lines), on a whole file, on a guided-review group, or on the review itself. */
export interface LinesAnchor {
  kind: 'lines'; file: string; side: Side; startLine: number; endLine: number;
  hunkId: string | null; round: number; linesHash?: string; drifted: boolean;
}
export interface FileAnchor { kind: 'file'; file: string; round: number }
export interface ReviewAnchor { kind: 'review'; round: number }
export interface GroupAnchor { kind: 'group'; groupId: string; round: number }
export type Anchor = LinesAnchor | FileAnchor | ReviewAnchor | GroupAnchor;
/** Whose move an open thread waits on (docs/protocol.md → Thread). */
export type ThreadState = 'awaiting-human' | 'verify-resolution' | 'unsent' | 'awaiting-agent';
export interface Thread {
  id: string; kind: ThreadKind; severity: Severity | null; status: 'open' | 'resolved' | 'outdated';
  /** Null unless the thread is open in the live view: past rounds and comparisons carry none. */
  state: ThreadState | null;
  disposition: 'fixed' | 'dismissed' | null; resolveProposed: boolean; anchor: Anchor;
  /** Outdated threads only; always null in past rounds and comparisons. */
  closed: { by: Author; disposition: 'fixed' | 'dismissed' | null } | null;
  openedBy: Author; unread: number; messages: Message[];
  /** Round views only: messages written after that round (not shown). */
  laterMessages?: number;
}

/** A thread's copy in a round comparison: `from` = as of round A (old side), `to` = as of round B (new side). */
export type ComparedThread = Thread & { placement: 'from' | 'to'; outdatedIn: number | null };
export type UnplacedReason = 'base-side' | 'unchanged-file' | 'no-lines';
export type UnplacedThread = ComparedThread & { reason: UnplacedReason };

/** Open threads of every anchor by state; the four sum to `ThreadCounts.open`. */
export interface ThreadStateCounts { awaitingHuman: number; verifyResolution: number; unsent: number; awaitingAgent: number }
export interface ThreadCounts { open: number; resolved: number; outdated: number }
export interface FileState {
  path: string; oldPath: string | null; status: 'added' | 'deleted' | 'modified' | 'renamed';
  binary: boolean; tooLarge: boolean; additions: number; deletions: number; hunks: number;
  verdicts: { pending: number; accepted: number; rejected: number } | null;
  threads: ThreadCounts; unread: number;
  /** Path of the innermost submodule the file is in; null for the project's own files and its submodules' reference rows. */
  submodule: string | null;
  /** On a submodule's reference row: why its changed files are not listed. */
  submoduleNote: string | null;
  /** The file's current hunk ids, in order. */
  hunkIds: string[];
  /** The human marked the file viewed and none of its hunks changed since. Always false off the live round. */
  viewed: boolean;
  /** Opaque: equal sig, identical diff response for the file. */
  sig: string;
}

export interface DiffLine { t: 'ctx' | 'add' | 'del'; old: number | null; new: number | null; text: string; noEol?: boolean }
export interface TextHunk {
  id: string; kind: 'text'; header: string; oldStart: number; oldLines: number; newStart: number; newLines: number;
  lines: DiffLine[]; verdict: Verdict | null;
}
export interface FileHunk { id: string; kind: 'file'; lines: []; verdict: Verdict | null }
export type Hunk = TextHunk | FileHunk;
/** A file in a diff response: FileState with its `hunks` and `threads` counts replaced by the lists. */
export type DiffFile = Omit<FileState, 'hunks' | 'threads'> & {
  hunks: Hunk[]; threads: Thread[];
  /** Line count per side in this response's round; null when the side does not exist or the file is binary/too large. */
  lineCount: { old: number | null; new: number | null };
};
/** A write response's new sig for the file it touched; null = unknown. */
export interface FileSig { path: string; sig: string | null }

/** Why a range review could not follow a history rewrite (docs/protocol.md → followBlocked codes). */
export type FollowBlockedCode = 'BASE_BRANCH_GONE' | 'OLD_HEAD_GONE' | 'BASE_NOT_FORK_POINT' | 'BASE_COMMIT_REWRITTEN' | 'REF_UNKNOWN' | 'NO_COMMON_ANCESTOR' | 'DIFF_TOO_LARGE';
export interface BaseRemap { from: string; to: string }
/** Why a refresh kept a commit base over a rewrite: every follow-blocked code but `DIFF_TOO_LARGE`, which only blocks a follow. */
export type NotFollowedCode = Exclude<FollowBlockedCode, 'DIFF_TOO_LARGE'>;
export interface NotFollowed { code: NotFollowedCode; reason: string }
/** What a move to a new round did to verdicts, threads and groups. */
export interface MoveCounts {
  hunks: { kept: number; reset: number; new: number };
  threads: { moved: number; drifted: number; outdated: number; dropped: number };
  groups: { kept: number; dropped: number };
}
/** A round made over a history rewrite (a sync or rebase): by the automatic follow or a refresh. */
export interface RoundSync { auto: boolean; baseRemapped: BaseRemap | null; notFollowed: NotFollowed | null; report: MoveCounts }

export interface Round { n: number; headSha: string; baseSha: string; createdAt: string; submittedAt: string | null; sync: RoundSync | null }
/** An open thread as the overview lists it, across every file. */
export interface ThreadDigest {
  id: string; kind: ThreadKind; severity: Severity | null; status: 'open'; state: ThreadState | null; anchor: Anchor; openedBy: Author;
  unread: number; resolveProposed: boolean; messages: number;
  first: { author: Author; at: string; preview: string };
  last: { author: Author; at: string; preview: string; proposeResolve: boolean };
}
/** One agent event on a thread, for the "since you last looked" feed. */
export interface ActivityItem {
  seq: number; at: string; actor: Author; event: 'opened' | 'replied' | 'proposed-resolution' | 'resolved';
  thread: { id: string; kind: ThreadKind; severity: Severity | null; anchor: Anchor };
}

export interface SubmissionRef { id: number | string; kind: 'round' | 'guide'; status: 'pending' | 'delivered' | 'failed' | 'superseded'; code: string | null; round: number }
export interface Submission extends SubmissionRef { recipient: string; text: string; deliveredAt?: string | null }

/** A thread as the round recap lists it; `anchor` routes through `threadPlace`. */
export interface RecapThread { id: string; kind: ThreadKind; where: string; anchor: Thread['anchor']; status: Thread['status']; note?: string }
export interface RecapHunk { id: string; path: string; side: 'new' | 'old' | null; line: number | null }
/** What the next round would send (`POST /reviews/:id/submissions/preview`); `text` is the prompt, rendered with the given note. */
export interface RoundRecap {
  round: number; kind: Kind; nothingToSubmit: boolean;
  hunks: { accepted: number; rejected: number; pending: number } | null;
  undecided: RecapHunk[];
  files: number | null;
  outgoing: (RecapThread & { note: string })[];
  needsYou: RecapThread[];
  waiting: number;
  text: string;
}

export interface ReviewSummary {
  id: string; project: string; worktree: string | null; branch: string | null; kind: Kind; target: unknown;
  label: string; title: string | null; status: 'open' | 'closed'; recipient: string | null; author: string | null; recipientRole: Role | null;
  round: number; headSha: string; baseSha: string; headMoved: boolean; dirty: boolean; checkoutGone: boolean;
  counts: { files: number | null; hunks: ({ pending: number; accepted: number; rejected: number } | { total: number }) | null; threads: ThreadCounts; threadStates: ThreadStateCounts };
  /** True until the first round is delivered, then while there is human activity newer than the last delivered round. */
  unsent: boolean;
  /** The review's change counter and the point the human last viewed up to ("since you last looked"). */
  seq: number; lastViewedSeq: number;
  mergeBlockers: number; unread: number; seenByHuman: boolean; rev: number; createdAt: string; createdBy: Author;
  lastSubmission: SubmissionRef | null;
  /** The current round's groups; null on uncommitted reviews. `ungrouped` is null while the snapshot is unreadable. */
  groups: { total: number; accepted: number; rejected: number; pending: number; ungrouped: number | null; guideMe: boolean } | null;
  /** History was rewritten under the current round and the review cannot follow it on this HEAD. */
  followBlocked: { code: FollowBlockedCode; reason: string; headSha: string } | null;
  /** The current round's `sync` with its counts, when the round came from following a history rewrite. */
  synced: ({ round: number; auto: boolean; baseRemapped: BaseRemap | null; notFollowed: NotFollowed | null } & MoveCounts) | null;
  snapshotError?: 'CHECKOUT_GONE' | 'SNAPSHOT_GONE' | 'DIFF_TOO_LARGE' | 'SYSTEM_UNREACHABLE' | 'GIT_TIMEOUT' | 'GIT_UNAVAILABLE' | 'TEMP_UNUSABLE' | 'INDEX_UNREADABLE';
}

/** Whose move an open review waits on: 'agent' = waiting on the agent, 'human' = your turn (docs/protocol.md → InboxItem). */
export type Turn = 'human' | 'agent';
/** The inbox sections, in served order (docs/protocol.md → InboxItem). */
export type InboxBucket = 'needs-you' | 'waiting' | 'nothing' | 'stale';
/** Why a review needs the human, most urgent first (docs/protocol.md → InboxItem). */
export type InboxReason = 'threads' | 'send-failed' | 'sync-blocked' | 'send-pending' | 'hunks' | 'groups' | 'not-opened' | 'unsent' | 'never-sent';
/** Why a review is stale (docs/protocol.md → InboxItem). */
export type StaleReason = 'checkout-gone' | 'idle';
/** An open review as `GET /inbox` lists it; `checkoutGone` null = cc could not say. */
export interface InboxItem {
  id: string; project: string; worktree: string | null; branch: string | null; kind: Kind; label: string; title: string; round: number;
  unread: number; seenByHuman: boolean; lastActivityAt: string; turn: Turn; checkoutGone: boolean | null;
  recipient: string | null; author: string | null;
  /** The verdict tally from the current round's stored hunk ids; null when that round stored none (uncommitted, or stored before ids were kept). */
  hunks: { pending: number; accepted: number; rejected: number } | null;
  /** Groups with no verdict. */
  groupsPending: number;
  threadStates: ThreadStateCounts;
  /** The human did something the next Submit round would still send. */
  unsent: boolean;
  /** The agent did something since the human last looked. */
  newActivity: boolean;
  lastSubmission: { status: SubmissionRef['status']; at: string } | null;
  /** The agent's newest act: a thread event, an update with no recorded detail, or null when the agent never acted. */
  lastAgentAction: { kind: 'thread'; event: ActivityItem['event']; thread: { id: string; kind: ThreadKind; anchor: Anchor }; at: string } | { kind: 'update'; at: null } | null;
  /** The section the server placed the row in (docs/protocol.md → InboxItem). */
  bucket: InboxBucket;
  /** Why the human has something to do, most urgent first; computed for every row, stale ones included. */
  reasons: InboxReason[];
  /** Why the row is stale; empty unless `bucket` is 'stale'. */
  staleReasons: StaleReason[];
}

export interface Session { sessionId: string; project: string; worktree: string | null; label: string | null; status: string; live: boolean; conductor: boolean; conducted: boolean; attached: boolean }
/** A project the active session is working on; `main` = something of it is on the main checkout. */
export interface SessionPlace { project: string; main: boolean; worktrees: string[] }
export interface Commit { sha: string; short: string; author: string; date: string; subject: string; merge: boolean }
export interface ForkPoint { ref: string; label: string; forkSha: string }
export interface CheckoutInfo { project: string; worktree: string | null; path: string; branch: string | null; headSha: string | null; dirty: boolean; exists: boolean }

export interface RefreshReport {
  unchanged: boolean; round: number;
  hunks?: { kept: number; reset: number; new: number };
  threads?: { moved: number; drifted: number; outdated: number; dropped: number };
  groups?: { kept: number; dropped: number };
  /** Range: the refresh came over a history rewrite; `baseRemapped` or `notFollowed` says what became of a commit base. */
  synced?: boolean; baseRemapped?: BaseRemap; notFollowed?: NotFollowed;
}

export type ThreadAnchorInput =
  | { kind: 'lines'; file: string; side?: Side; startLine: number; endLine?: number }
  | { kind: 'hunk'; hunkId: string }
  | { kind: 'file'; file: string }
  | { kind: 'group'; groupId: string }
  | { kind: 'review' };

/** A hunk as a guide lists it: `file` is null while the snapshot is unreadable. */
export interface GuideHunk { id: string; file: string | null; verdict: Verdict }
export interface GuideGroup {
  id: string; order: number; title: string; description: string; hunks: GuideHunk[]; verdict: Verdict;
  proposedBy: Author; threads: ThreadCounts; unread: number;
}
/** A group that left the current round (dropped by a refresh, or replaced by a re-proposal); its threads stay. */
export interface RetiredGroup { id: string; title: string; retiredIn: number; reason: 'refresh' | 'reproposal' }
export interface GuideMe { offered: boolean; noGroups: boolean; droppedGroups: number; newUngrouped: number }
export interface GuideView {
  round: number; groups: GuideGroup[]; ungrouped: GuideHunk[] | null; threads: Thread[]; retired: RetiredGroup[]; guideMe: GuideMe;
}
