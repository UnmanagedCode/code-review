# Protocol

REST under `/api` (JSON), an SSE stream, and the cc MCP endpoint. Behaviour behind each is in [features.md](features.md). UI code calls these as relative `api/…` URLs.

## Conventions

- Success: `{ok: true, …}`. Refusal: `{ok: false, code, reason}` with the HTTP status from the table below. An unexpected exception is `500 {ok:false, code:'INTERNAL', reason}`. Malformed JSON is `400 INVALID_ARGUMENT`. An unrouted `/api/*` path is `404 {error}`.
- **Mutating requests (any method but GET/HEAD/OPTIONS, `POST /mcp` included) must send `Content-Type: application/json`, even with no body** (the UI's `api()` helper does), else `415 UNSUPPORTED_MEDIA_TYPE`. A cross-site HTML form cannot send that type, so it cannot trigger `refresh` or `submissions`.
- **Limits:** a message or thread body is at most `MAX_BODY_CHARS` (20 000, `src/threads.js`) characters, else `413 BODY_TOO_LARGE`. The SSE feed has no client cap (the store's change emitter has no listener limit; listeners are removed on disconnect).
- `worktree: ""` means the main checkout, like an omitted or `null` one, in `POST /reviews` and MCP `open_review`.
- Source of truth for codes and statuses: `HTTP_STATUS` in `src/refusals.js`.
- Env: `CONDUCTOR_PLUGIN_DATA_DIR` (store dir, absolute, injected by cc; unset, empty or relative → 503 `STORE_UNCONFIGURED`); `PROJECTS_ROOT` (injected by cc; read only by the boot migration of a legacy store, see `docs/architecture.md` Migrations); `CONDUCTOR_URL` (cc base URL, injected by cc); `CODE_REVIEW_CC_TIMEOUT_MS` (per-attempt timeout of the cc GET routes, default `DEFAULT_TIMEOUT_MS` in `src/cc.js`); `CODE_REVIEW_CC_RETRY_MS` (base of the wait between cc attempts, default `DEFAULT_RETRY_MS` in `src/ccFetch.js`; the wait triples per further retry); `CODE_REVIEW_GIT_TIMEOUT_MS` (per-command timeout of `POST /api/exec`, default and cap set by `timeoutMs` in `src/exec.js`, capped at cc's `EXEC_MAX_TIMEOUT_MS`); `CODE_REVIEW_LOOKUP_TTL_MS` (how long a positive cc project or worktree lookup is reused across requests, default `DEFAULT_LOOKUP_TTL_MS` in `src/lookups.js`; `0` = never reused; read per call); `PORT` (default 7400).

## Refusal codes

| Status | Codes |
|---|---|
| 400 | `INVALID_ARGUMENT` `BAD_REF` `BASE_REQUIRED` `LINE_OUT_OF_RANGE` `SEVERITY_REQUIRED` `CALLER_UNKNOWN` `GROUP_EMPTY` (a proposed group with no hunks) |
| 404 | `PROJECT_UNKNOWN` `CHECKOUT_UNKNOWN` `REF_UNKNOWN` `REVIEW_UNKNOWN` `THREAD_UNKNOWN` `HUNK_UNKNOWN` `FILE_NOT_IN_DIFF` `SUBMISSION_UNKNOWN` `COMMIT_NOT_IN_RANGE` `RECIPIENT_UNKNOWN` `ROUND_UNKNOWN` `AUTHOR_UNKNOWN` (MCP only) `GROUP_UNKNOWN` (not a group of the current round; retired ids included) |
| 409 | `CHECKOUT_GONE` `NO_COMMON_ANCESTOR` `UNBORN_HEAD` `IMMUTABLE_TARGET` `NO_VERDICTS` `NO_GROUPS` (an uncommitted review has no groups) `REVIEW_CLOSED` `STALE_HUNKS` (a viewed mark for hunk ids that are not the file's current ones) `BINARY_FILE` `NO_RECIPIENT` `NOTHING_TO_SUBMIT` `SUBMISSION_NOT_PENDING` `THREAD_DROPPED` `INDEX_UNREADABLE` (git cannot read the checkout's index: damaged, not a regular file, or a split index whose shared index file is missing or damaged; an index symlink refuses uncommitted reviews) |
| 410 | `SNAPSHOT_GONE` (a pinned sha was garbage-collected) |
| 413 | `DIFF_TOO_LARGE` (a diff, or a working-tree file read, over `MAX_DIFF_BYTES` in `src/git.js`) `BODY_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 502 | `CONDUCTOR_UNAVAILABLE` (also: a cc without `POST /api/exec`) `SYSTEM_UNREACHABLE` (the checkout's system or target cannot be asked) `GIT_UNAVAILABLE` (git or `sh` cannot start on the system) `TEMP_UNUSABLE` (the system's `TMPDIR` is relative, missing, unwritable, holds a line terminator, or is inside the checkout or its git dir; or the private index dir could not be created or prepared there) |
| 503 | `STORE_UNCONFIGURED` (the server still serves `/health` and the UI) |
| 504 | `GIT_TIMEOUT` (a command passed `CODE_REVIEW_GIT_TIMEOUT_MS`) |

## Shapes

- **ReviewSummary:** `id, project, worktree, branch, kind, target, label, title, status, recipient, author|null, recipientRole, round, headSha, baseSha, headMoved, dirty, checkoutGone, counts:{files, hunks, threads:{open,resolved,outdated}, threadStates}, unsent, seq, lastViewedSeq, mergeBlockers, unread, seenByHuman, rev, createdAt, createdBy, lastSubmission:{id,status,code,round,kind}|null, groups, followBlocked, synced`.
  - `followBlocked`: `{code, reason, headSha}` when history was rewritten under the current round of a range review and it cannot follow on HEAD `headSha` (see [features](features.md#following-a-sync-or-rebase)), else `null`. `code` is one of the codes below; `reason` is prose.
  - `synced`: the current round's `sync` as `{round, auto, baseRemapped:{from,to}|null, notFollowed:{code,reason}|null, hunks:{kept,reset,new}, threads:{moved,drifted,outdated,dropped}, groups:{kept,dropped}}` when that round came from following a history rewrite (`auto: true`: the automatic follow; `false`: a refresh over one), else `null`.
  - `followBlocked` / `notFollowed` codes (`planBase` in `src/syncFollow.js`, and the base's resolution):

    | Code | Why the base cannot follow |
    |---|---|
    | `BASE_BRANCH_GONE` | the worktree's base branch (cc's `baseBranch`) no longer resolves |
    | `OLD_HEAD_GONE` | the round's head is gone from the object store, so the old fork point is unknown |
    | `BASE_NOT_FORK_POINT` | a sha base on the base branch other than the old fork point, older or newer (where it should move is unknown; keeping it changes which upstream commits the range covers) |
    | `BASE_COMMIT_REWRITTEN` | a sha base among the branch's own commits with no unique patch-id counterpart (dropped, squashed, changed in a conflict), or gone from the store |
    | `REF_UNKNOWN` | a ref base that no longer resolves |
    | `NO_COMMON_ANCESTOR` | the base shares no history with the new HEAD |
    | `DIFF_TOO_LARGE` | the history read to plan a commit base, or the rewritten range's diff, is over the size limit (`followBlocked` only) |
  - `groups` is `{total, accepted, rejected, pending, ungrouped, guideMe}` (the current round's groups; `ungrouped` counts hunks in no group, `null` while the snapshot is unreadable; `guideMe` is a boolean), or `null` on uncommitted reviews.
  - `counts.hunks` is `{pending,accepted,rejected}`, or `{total}` for uncommitted reviews. On range and commit reviews, while a file has a `submoduleNote`, it and `mergeBlockers` also count the round's stored hunks and every stored verdict, so it can exceed the sum of the FileStates' `verdicts`.
  - `counts.threadStates` is `{awaitingHuman, verifyResolution, unsent, awaitingAgent}`: the open threads of every anchor by `Thread.state`. The four sum to `counts.threads.open`.
  - `unsent` (boolean): a Submit round would still send something (`unsentActivity` in `src/threadState.js`): true until the first round is delivered, then while there is human activity newer than the last delivered round.
  - `seq` and `lastViewedSeq`: the review's change counter and the point the human last viewed up to. UI-only: MCP json omits both.
  - `snapshotError` (`CHECKOUT_GONE|SNAPSHOT_GONE|DIFF_TOO_LARGE|TEMP_UNUSABLE|INDEX_UNREADABLE|SYSTEM_UNREACHABLE|GIT_TIMEOUT|GIT_UNAVAILABLE`) is present when the diff is unreadable; `counts.files` and `counts.hunks` are then `null`. With `INDEX_UNREADABLE` `checkoutGone` and `dirty` are `false`, on range and commit reviews too (the status cannot be read). With `TEMP_UNUSABLE` or one of the last three the system could not serve the read: `checkoutGone` and `dirty` are then `false`, never a claim that the checkout is missing.
- **InboxItem** (`GET /inbox`): `id, project, worktree, branch, kind, label, title, round, unread, seenByHuman, lastActivityAt, turn, checkoutGone, recipient, author, hunks, groupsPending, threadStates, unsent, newActivity, lastSubmission, lastAgentAction, bucket, reasons, staleReasons`. Every field is read from the store (plus `checkoutGone` from cc's metadata): the inbox runs no git.
  - `recipient`, `author`: the review's session ids, or `null`.
  - `hunks`: `{pending, accepted, rejected}` over the current round's stored hunk ids (`storedHunkTally` in `src/rollup.js`); `null` when that round stored none (an uncommitted review, or a round stored before ids were kept).
  - `groupsPending`: the current round's groups with no verdict. `threadStates` and `unsent`: as in ReviewSummary.
  - `newActivity`: the agent acted since the human last viewed the review (`agentSeq > lastViewedSeq`).
  - `lastSubmission`: `{status, at}` of the newest submission (`at` = `deliveredAt`, else `composedAt`), or `null`.
  - `lastAgentAction`: `null` when the agent never acted; `{kind:'thread', event (opened|replied|proposed-resolution|resolved), thread:{id, kind, anchor}, at}` when the newest agent act is a thread event; else `{kind:'update', at:null}` (an agent refresh or group proposal stores no `seq` of its own).
  - `lastActivityAt`: ISO time of the review's latest activity (what counts: [features](features.md#review-ui) → Inbox).
  - `bucket`: the section (`triage` in `src/triage.js`; the values are `BUCKETS`). The first rule that matches wins: `stale` when `staleReasons` is non-empty; `waiting` when `turn` is `agent`; `needs-you` when `reasons` is non-empty; else `nothing`.
  - `reasons`: why the human has something to do, computed for every row (a stale or waiting row still lists them), in the urgency order of `REASONS` in `src/triage.js`: `threads` (a thread in awaiting-human or verify-resolution), `send-failed` and `send-pending` (the newest submission's status), `sync-blocked` (`followBlocked` is set), `hunks` (`hunks.pending > 0`), `groups` (`groupsPending > 0`), `not-opened` (`!seenByHuman`). Fallbacks, only when none of those applies and `unsent` is true: `never-sent` when no round was ever delivered, else `unsent`.
  - `staleReasons`: a subset of `checkout-gone` (`checkoutGone === true`; `null` never counts) and `idle` (now − `lastActivityAt` strictly greater than `STALE_AFTER_MS` in `src/triage.js`, evaluated once per request).
  - `turn`: `agent` when the newest submission is `delivered` and no agent message or agent refresh adding a round came after it was composed (`turnOf` in `src/rollup.js`); else `human`.
  - `checkoutGone`: `true` when cc does not know the project (its location route answers `PROJECT_UNKNOWN`), or (worktree reviews) its worktree list lacks the worktree; `false` when both know it; `null` when a lookup failed and none said gone. Lookups may be served from the cache (`CODE_REVIEW_LOOKUP_TTL_MS`), so a checkout deleted within that time still shows `false`.
- **FileState:** `path, oldPath, status (added|deleted|modified|renamed), binary, tooLarge, additions, deletions, hunks (count), verdicts:{pending,accepted,rejected}|null, threads:{open,resolved,outdated}, unread, submodule, submoduleNote, hunkIds, viewed, sig`.
  - `submodule`: the path of the innermost submodule the file is in; `null` for the project's own files and the reference rows of its direct submodules. `submoduleNote`: on a reference row whose files are not listed, why, as a sentence ([features](features.md#submodules)); else `null`. Both are computed on read, never stored.
  - `hunkIds`: the file's hunk ids in this view, in order. `viewed`: the human marked the file viewed (`PUT …/files/viewed`) and the set of hunk ids it had then equals the current one, so any change to a hunk's own +/− lines, a new hunk or a rename clears it (the verdict survival rule). Always `false` in a past-round, commit-filter or comparison view. Both feed `sig`.
  - `sig`: an opaque 20-hex string. Within one view (live, a past round, a comparison, a commit filter), equal `sig`s mean the file's whole response is identical: content (hunk texts, blob ids, the round's shas), its FileState fields, its hunks' verdicts and its threads as that view renders them, replies, `unread` and status included. A FileState's `sig` equals the same file's DiffFile `sig` in the matching diff (`GET /reviews/:id` ↔ `diff`, `rounds/:n` ↔ `diff?round=n`).
- **DiffFile** (`diff`, `diff?round=`, `diff?commit=`, `compare`): FileState + `hunks:[Hunk], threads:[Thread], lineCount:{old, new}, sig`.
  - `lineCount.old` / `.new`: each side's `total` as `GET /reviews/:id/file` reports it in that response's round (compare: old = round A's head, new = round B's head); `null` for a side the file lacks (`added` → old, `deleted` → new) and both `null` for binary or `tooLarge` files. An empty side is `0` (which `GET …/file` cannot window). Exception: an uncommitted file whose working-tree bytes differ from what git diffs (a clean filter such as git-lfs, a symlink) gets the count of the content the diff shows.
- **fileSig** (on `POST …/threads`, `POST …/messages`, `PATCH …/threads/:tid`, `PUT …/verdict`, `POST …/accept-file`, `PUT …/files/viewed`): `{path, sig}`, the `sig` the live `diff?file=<path>` shows after the write; `sig` is `null` when the path is not in the current diff or the snapshot is unreadable (the write itself still succeeds). A thread write on a review- or group-anchored thread returns `fileSig: null` (it touches no file).
- **Hunk:** text `{id, kind:'text', header, oldStart, oldLines, newStart, newLines, lines:[{t:'ctx'|'add'|'del', old, new, text, noEol?}], verdict}`; file-level `{id, kind:'file', lines:[], verdict}`. `verdict` is `null` for uncommitted reviews, in the commit filter view, in past-round views and in round comparisons.
- **Thread:** `id, kind, severity, status (open|resolved|outdated), state, disposition, closed:{by:Author, disposition}|null, resolveProposed, anchor, openedBy, unread, messages:[{id, author, body, at, round, proposeResolve, citations:[{raw,path,startLine,endLine}]}]`.
  - `closed`: only on an `outdated` thread, whose `status` never changes: its close, by a human `PATCH … {closed:true}`, an agent `reply` with `resolve`, or carried from its resolution when a resolved thread went outdated. A closed thread's `unread` is 0. `closed.disposition` is the close's; the thread's own `disposition` is the one it had before going outdated.
  - `state`: whose move an open thread waits on, from who acted last (`threadState` in `src/threadState.js`); `null` unless `status` is `open`.

    | `state` | When | UI label |
    |---|---|---|
    | `awaiting-human` | an agent acted last, no proposal | Needs your reply |
    | `verify-resolution` | an agent acted last and proposed resolving | Agent says fixed — verify |
    | `unsent` | the human acted last and no delivered round was composed at or after that act | Will be sent |
    | `awaiting-agent` | the human acted last and a delivered round was composed at or after that act | Waiting on agent |

    - A human act is a message, or a status change (a reopen or a human resolve) that no message carries.
    - Only a delivered `round` submission counts as sent: a pending, failed, superseded or `guide` submission does not. This is the same cutoff as the "since" point of the Submit round prompt.
    - A human reply after an agent's proposal gives `unsent`, though `resolveProposed` stays true.
    - Past-round views and comparisons carry `state: null`.
- **ThreadDigest** (`GET /reviews/:id` → `openThreads`): `id, kind, severity, status:'open', state, anchor, openedBy, unread, resolveProposed, messages (count), first:{author, at, preview}, last:{author, at, preview, proposeResolve}`. `preview` is the message's first non-blank line, plain text, clipped to `PREVIEW_CHARS` (`src/overview.js`).
- **ActivityItem** (`GET /reviews/:id` → `activity`): `seq, at, actor, event ('opened'|'replied'|'proposed-resolution'|'resolved'), thread:{id, kind, severity, anchor}` (an agent closing an outdated thread is `resolved`). Agent thread messages only, newest first, strictly decreasing `seq`, at most `ACTIVITY_LIMIT`. Group proposals and agent refreshes are not listed (they store no `seq`).
- **`anchor`**, by `anchor.kind`:

  | `kind` | Fields | On |
  |---|---|---|
  | `lines` | `kind, file, side, startLine, endLine, hunkId, round, linesHash, drifted` | lines of one side (a thread started on a hunk is a `lines` anchor over the hunk, with its `hunkId`) |
  | `file` | `kind, file, round` | the whole file `file` (the snapshot's new path); binary and too-large files included |
  | `group` | `kind, groupId, round` | a group of the current round; `round` is the last round the group was in (advances with a carried group) |
  | `review` | `kind, round` | the review itself; `round` is the creation round and never advances |

  Per-file lists (`DiffFile.threads`, FileState counts, `fileSig`, `list_threads file=`) match on `anchor.file`, so they hold `lines` and `file` threads, never `review` or `group` ones; neither are in `outdatedThreads`, `reviewThreads`, past-round views or comparisons (group threads are in `guide.threads`). `counts.threads`, `unread` and `mergeBlockers` count every thread whatever its anchor (`unread` skips closed outdated threads; `counts.threads.outdated` counts closed and unclosed alike).
- **`anchor.round`:** the round whose snapshot the anchor's `lines` and `linesHash` come from (a file anchor: the round its file was last found in): the round the thread was created in, advanced to the new round whenever a refresh re-anchors it; a review anchor's never advances. On a range review the anchor it had in each earlier round is kept and past-round views show it. A message's own `round` never changes.
- **Thread in a past-round view** (`GET /reviews/:id/rounds/:n`, `diff?round=`): the same shape as of round n, plus `laterMessages` (messages written after round n, not included). `messages` stop at round n; `unread` is 0; `resolveProposed` is false; `status` is its current one, except that a thread outdated after round n shows `resolved` if it carries a resolution, else `open`. `closed` is always `null`: closing an outdated thread changes no past view (comparisons copy this shape). Past rounds are views of range reviews only.
- **Thread in a round comparison** (`GET /reviews/:id/compare`): a copy of a thread, in the past-round Thread shape, plus `placement` and `outdatedIn`. A thread live in round A (`from`) gets a `placement:'from'` copy as of A; one live in round B (`to`) a `placement:'to'` copy as of B; a thread live in both gets both. `outdatedIn` (from-copies only, else `null`): the round it went outdated in when that is ≤ B. Threads outdated by A, or opened after B, are absent.
  - **Coordinates:** the comparison's old side is round A's head and its new side round B's head. A placed copy's anchor has `file` = the comparison file's path, `side` = `old` (from) or `new` (to), its round's `startLine`/`endLine` unchanged, and `hunkId` = the comparison hunk holding it (`null` on context); `round`, `linesHash` and `drifted` stay its round's. A `file` anchor's copy is placed on its comparison file by the same file match (binary or too large included) and keeps `{kind, file: <comparison path>, round}`.
  - **Unplaced copy:** `+ reason`, anchor unchanged. `base-side` (a `side:'old'` anchor has no place between two heads), `unchanged-file` (no comparison file holds it: from-copies match `oldPath ?? path` and skip `added` files, to-copies match `path` and skip `deleted` ones), `no-lines` (a `lines` anchor on a binary or too-large file).
  - Group threads are in no past-round view or comparison.
  - Review threads are not compared: they are in neither the files, `unplaced` nor `counts`, only in the response's `reviewThreads`.
- **`anchor.drifted`:** true only if the latest re-anchoring found the thread by surrounding context; finding the exact lines again clears it.
- **GuideView** (`GET /reviews/:id` → `guide`; `null` on uncommitted reviews):
  ```
  { round,
    groups: [{id, order, title, description, hunks:[{id, file, verdict}], verdict: pending|accepted|rejected,
              proposedBy: Author, threads:{open,resolved,outdated}, unread}],
    ungrouped: [{id, file, verdict}] | null,   // diff order; null while the snapshot is unreadable (a group's hunk `file` is then null)
    threads: [Thread],                          // every group-anchored thread, any status, in thread-number order
    retired: [{id, title, retiredIn, reason: 'refresh'|'reproposal'}],
    guideMe: {offered, noGroups, droppedGroups, newUngrouped} }
  ```
  `groups` is the current round's. A hunk's `verdict` is its own, so a carried accepted group can list a pending hunk.
- **Round** (`GET /reviews/:id` → `rounds`, and the past-round and compare views): `{n, headSha, baseSha, fingerprint, createdAt, submittedAt, sync}`. `sync` is `{auto, baseRemapped:{from,to}|null, notFollowed:{code,reason}|null, report:{hunks, threads, groups}}` on a round made over a history rewrite (the counts as in a refresh result), else `null`.
- **RoundRecap** (`…/submissions/preview`): `{round, kind, nothingToSubmit, hunks:{accepted,rejected,pending}|null (null: uncommitted or snapshot unreadable), undecided:[{id, path, side:'new'|'old'|null, line:number|null}] (every pending hunk the snapshot lists, diff order; fewer than `hunks.pending` when a stored hunk without a verdict is hidden behind a `submoduleNote`), files:number|null (uncommitted only), outgoing:[{id, kind, where, note, anchor, status}] (exactly the prompt's thread list), needsYou:[{id, kind, where, anchor, status}], waiting:number, text}`. Each open thread is in exactly one of `outgoing`, `needsYou` (open and the agent acted last) or `waiting` (only once a round was delivered). `text` is the prompt rendered with the given `note`; its note thread id is a prediction.
- **Submission** adds `kind: 'round'|'guide'` (in `GET /reviews/:id` `submissions`, and the composed and recorded results).
- **Author:** `{kind:'human'}` or `{kind:'session', sessionId, role: author|reviewer|conductor}`.
- **Session:** `sessionId, project, worktree, label, status, live, conductor, conducted, attached`. `label` is cc's `displayLabel`, else its `title`, else `null`; the UI then shows the session id.
- **SessionPlace:** `project, main, worktrees` — `main`: a live row of the session is on the project's main checkout, or a spawn-history entry records no worktrees; `worktrees`: sorted names.

## Endpoints

| Method + path | Request | Success body | Refusals |
|---|---|---|---|
| `GET /projects` | | `{projects:[{name}]}` (every cc project, local or on a System) | `CONDUCTOR_UNAVAILABLE` |
| `GET /checkout` | `?project&worktree` (omit `worktree` for main) | `{checkout:{project, worktree, path, branch, headSha, dirty, exists}, forkPoints:[{ref,label,forkSha}], worktrees:[{worktreeName,branch}]}` | `INVALID_ARGUMENT`, `PROJECT_*`, `CHECKOUT_UNKNOWN`, `SYSTEM_UNREACHABLE` `GIT_TIMEOUT` `GIT_UNAVAILABLE` |
| `GET /checkout/lookup` | `?project&worktree` (omit `worktree` for main) | `{checkout:{project, worktree}}` (`worktree: null` = main): names a checkout from cc's project and worktree records only (`lookupCheckout`): code-review runs no git for it (cc may filter its worktree records with `git worktree list` on a reachable System, and falls back to the records when the System refuses), so it answers while the checkout's System is down. Serves the row menu | `INVALID_ARGUMENT` (no `project`), `PROJECT_UNKNOWN`, `CHECKOUT_UNKNOWN`, `CONDUCTOR_UNAVAILABLE` |
| `GET /checkout/commits` | `?project&worktree&limit` (default 50, max 500) | `{commits:[{sha, short, author, date, subject, merge}]}` | as above, `CHECKOUT_GONE` |
| `GET /checkout/commit` | `?project&worktree&ref` (any ref, full or abbreviated sha, `HEAD`…) | `{commit:{sha, short, author, date, subject, merge}}`: the commit `ref` names | as above, `BAD_REF` (also for a missing `ref`), `REF_UNKNOWN`: the same ref validation as `POST /reviews` |
| `GET /sessions` | `?project&worktree` | `{sessions:[Session]}` (all cc sessions; `attached` is relative to the checkout) | `INVALID_ARGUMENT`, `CONDUCTOR_UNAVAILABLE` |
| `GET /integrations` | | `{codeGit:{id} \| null}`: code-git's plugin id when cc's `GET /api/plugins` has a row with `id` `code-git` (`CODE_GIT_PLUGIN` in `src/integrations.js`), `enabled` and `hasFrontend`; else null | `CONDUCTOR_UNAVAILABLE` |
| `GET /sessions/:sessionId/places` | | `{places:[SessionPlace]}`: the session's own checkout, then the checkouts of the workers it owns (live, by project name), then those it has spawned workers into (`lastSpawnAt` (ISO string) newest first, then project name); `.conduct` omitted; an unknown id gives `[]` | `CONDUCTOR_UNAVAILABLE` (instances route only: a failing history route is logged and the places come from live rows alone) |
| `GET /reviews` | `?project&worktree&status` (`open`, `closed` or `all`; `all` or no `status` = every status); no `worktree` = every checkout, empty `worktree=` = main | `{reviews:[ReviewSummary]}` newest first | |
| `GET /inbox` | | `{reviews:[InboxItem]}`: every open review of every project and checkout, each with its triage. Sorted by `bucket` (`BUCKETS` order), then for `needs-you` rows by the index of the first of `reasons` in `REASONS`, then `lastActivityAt` descending, then `id` descending (`compareRows`). The UI re-sorts each section by the viewer's local calendar day of `lastActivityAt`, newest first, and keeps this order within a day (`groupInbox` in `frontend/src/lib/inbox.ts`). Reads the store and asks cc each project's location (once per project with an open review) and worktree list (once per project with an open worktree review); runs no git. A failed cc lookup gives `checkoutGone:null`, never a refusal | |
| `POST /reviews` | `{project, worktree|null, kind?, base?, sha?, recipient?, title?}` (`author` is refused `INVALID_ARGUMENT`: the human path takes none) | `{review, reused}` | `INVALID_ARGUMENT` `BAD_REF` `REF_UNKNOWN` `BASE_REQUIRED` `NO_COMMON_ANCESTOR` `UNBORN_HEAD` `PROJECT_*` `CHECKOUT_*` `RECIPIENT_UNKNOWN` |
| `GET /reviews/:id` | | `{review, files:[FileState], rounds, submissions, outdatedThreads:[Thread], reviewThreads:[Thread], guide, openThreads:[ThreadDigest], activity:[ActivityItem]}` (`reviewThreads`: every review-anchored thread; they never go outdated; `openThreads`: every open thread of any anchor in thread-number order, so a cross-file list needs no per-file diff fetch) | `REVIEW_UNKNOWN` |
| `PATCH /reviews/:id` | `{recipient? (null clears), title?, status?: open|closed}` | `{review}` | `RECIPIENT_UNKNOWN` |
| `DELETE /reviews/:id` | | `{ok}` | `REVIEW_UNKNOWN` |
| `GET /reviews/:id/diff` | `?file` optional | `{review, files:[DiffFile]}`; threads are the non-outdated ones on that file | `FILE_NOT_IN_DIFF` `SNAPSHOT_GONE` `CHECKOUT_GONE` `DIFF_TOO_LARGE` |
| `GET /reviews/:id/diff?commit=<sha>` | range reviews; sha or ≥7-char prefix | `{readOnly:true, commit:{sha,subject}, files:[DiffFile]}` (hunk verdicts `null`, no threads) | `COMMIT_NOT_IN_RANGE`, `INVALID_ARGUMENT` for other kinds |
| `GET /reviews/:id/diff?round=<n>` | range reviews; `n` a stored round (the current one included); `file` optional | `{readOnly:true, round:Round, files:[DiffFile]}` as of round n: hunk and file verdicts `null`; threads are those placed in that file then and not outdated by then (past-round Thread shape) | `ROUND_UNKNOWN` `FILE_NOT_IN_DIFF` (not in that round) `SNAPSHOT_GONE` `CHECKOUT_GONE`; `INVALID_ARGUMENT` for other kinds, a non-positive-integer `n`, or with `commit` |
| `GET /reviews/:id/rounds/:n` | range reviews; `n` as above | `{readOnly:true, round:Round, files:[FileState] (verdicts null, thread counts and unread as of then), counts:{open,resolved,outdated}, outdatedThreads:[Thread], reviewThreads:[Thread] (as of round n)}` | `ROUND_UNKNOWN` `SNAPSHOT_GONE` `CHECKOUT_GONE` `REVIEW_UNKNOWN`; `INVALID_ARGUMENT` as above |
| `GET /reviews/:id/compare` | `?from&to`: range reviews; two stored rounds, `from` < `to` (the current one included) | `{readOnly:true, from:Round, to:Round, files:[DiffFile with compared Threads], counts:{open,resolved,outdated}, unplaced:[unplaced Thread], reviewThreads:[Thread] (as of round B)}`: `git diff <from head> <to head>`, keeping a file iff its `path` is in round B's diff or its `oldPath ?? path` in round A's; hunk and file verdicts `null`, `unread` 0. `counts`: the compared threads as of B. Per-file `threads` and `unplaced` are in thread-number order; `unplaced` holds each thread with no placed copy once (its to-copy if it has one) | `INVALID_ARGUMENT` (other kinds, a non-positive-integer round, `from` ≥ `to`) `ROUND_UNKNOWN` `SNAPSHOT_GONE` `CHECKOUT_GONE` `DIFF_TOO_LARGE` `REVIEW_UNKNOWN` |
| `GET /reviews/:id/commits` | | `{commits}` of the current round (range: `baseSha..headSha`; commit: that one; uncommitted: none) | |
| `GET /reviews/:id/file` | `?path&side=old|new&start&end&round` (`round`: range reviews, read that round instead of the current one; refusals as for `diff?round`) | `{path, side, total, lines:[{n,text}]}` | `LINE_OUT_OF_RANGE` `FILE_NOT_IN_DIFF` (path absent on that side) `BINARY_FILE` (the snapshot's binary flag, so `-diff` attributes count) |
| `PUT /reviews/:id/hunks/:hunkId/verdict` | `{verdict: pending|accepted|rejected}` (`pending` clears) | `{hunkId, verdict, clearedGroups:[groupId], fileSig, review}` (`clearedGroups`: groups holding the hunk whose verdict differed and was cleared) | `NO_VERDICTS` `HUNK_UNKNOWN` `REVIEW_CLOSED` `INVALID_ARGUMENT` |
| `PUT /reviews/:id/groups/:groupId/verdict` | `{verdict: pending|accepted|rejected}` (`pending` reopens) | `{groupId, verdict, hunks:[{id, verdict}] (the hunks whose verdict changed), fileSigs:[{path, sig}] (one per touched file), guide:GuideView, review}`; writes the group's verdict and its hunks' (see [features](features.md#groups-guided-review)); `pending` on an already pending group writes nothing; another unchanged verdict re-runs its hunk writes and writes nothing when none changes | `NO_GROUPS` `GROUP_UNKNOWN` `REVIEW_CLOSED` `INVALID_ARGUMENT` |
| `POST /reviews/:id/accept-file` | `{file, hunkIds:[id]}` (ids of that file's hunks, as shown pending) | `{file, accepted:[hunkId], clearedGroups, fileSig, review}` (`accepted` = ids that changed; ids with a verdict are skipped) | `NO_VERDICTS` `FILE_NOT_IN_DIFF` `HUNK_UNKNOWN` (any id not in that file this round; nothing written) `REVIEW_CLOSED` `INVALID_ARGUMENT` |
| `PUT /reviews/:id/files/viewed` | `{file, hunkIds: [id] \| null}`: marks the file viewed with the ids the UI showed, or clears the mark (`null`). Works on uncommitted reviews. Not activity: no `seq`, no `lastActivityAt` (the store write bumps `rev`). REST only | `{file, viewed, fileSig, review}` | `INVALID_ARGUMENT` `REVIEW_CLOSED` `FILE_NOT_IN_DIFF` `STALE_HUNKS` (the id set is not the file's current one; nothing written) |
| `POST /reviews/:id/threads` | `{anchor, kind, severity?, body}`; `anchor` is `{kind:'lines', file, side?, startLine, endLine?}`, `{kind:'hunk', hunkId}`, `{kind:'file', file}`, `{kind:'group', groupId}` or `{kind:'review'}` | `{thread, fileSig}` (human-authored; `fileSig` null for a review or group anchor) | `LINE_OUT_OF_RANGE` `FILE_NOT_IN_DIFF` `BINARY_FILE` (lines and hunk anchors only) `HUNK_UNKNOWN` `GROUP_UNKNOWN` `NO_GROUPS` `SEVERITY_REQUIRED` `INVALID_ARGUMENT` (anchor checks below) `REVIEW_CLOSED` |
| `POST /reviews/:id/threads/:tid/messages` | `{body}` | `{thread, fileSig}` | `THREAD_UNKNOWN` `THREAD_DROPPED` `REVIEW_CLOSED` |
| `PATCH /reviews/:id/threads/:tid` | `{status: resolved|open, disposition?: fixed|dismissed}` on a live thread; `{closed: true|false, disposition?: fixed|dismissed}` on an outdated thread (closing a finding needs `disposition`; status, resolution and disposition are untouched) | `{thread, fileSig}` | `INVALID_ARGUMENT` (finding without disposition, `status` on an outdated thread, `closed` on a live one, both keys, a non-boolean `closed`) `THREAD_*` |
| `POST /reviews/:id/refresh` | | `{unchanged, round, hunks:{kept,reset,new}, threads:{moved,drifted,outdated,dropped}, groups:{kept,dropped}}` (`threads.outdated` counts group threads of dropped groups); a range review's also `synced` (true when history was rewritten under the previous round), with `baseRemapped:{from,to}` when a sha base was remapped or `notFollowed:{code,reason}` when it was kept; `unchanged:true` carries only `round` | `IMMUTABLE_TARGET` `CHECKOUT_GONE` `REVIEW_CLOSED` `REF_UNKNOWN` `NO_COMMON_ANCESTOR` |
| `POST /reviews/:id/submissions/preview` | `{note?}` | `{recap: RoundRecap}`: what the next round would send; it writes no submission and no note thread (an uncommitted review's read-path sweep still applies, as for any read); never refuses `NOTHING_TO_SUBMIT` (it sets `nothingToSubmit`) | `NO_RECIPIENT` `REVIEW_CLOSED` `INVALID_ARGUMENT` |
| `POST /reviews/:id/submissions` | `{note?}` | `{submission:{id, round, recipient, text, status, kind:'round'}}`; a non-blank `note` is stored as an open human `comment` thread on the review (`anchor.kind` `review`) in the same write | `NO_RECIPIENT` `NOTHING_TO_SUBMIT` (a note alone is new activity) `REVIEW_CLOSED` `INVALID_ARGUMENT` `BODY_TOO_LARGE` |
| `POST /reviews/:id/guide` | | `{submission:{id, round, recipient, text, status, kind:'guide'}}`: the Guide me prompt; delivered through the same `…/submissions/:sid/result` | `NO_GROUPS` `NO_RECIPIENT` `REVIEW_CLOSED` |
| `POST /reviews/:id/submissions/:sid/result` | `{ok, code?}` | `{submission}` | `SUBMISSION_UNKNOWN` `SUBMISSION_NOT_PENDING` `INVALID_ARGUMENT` |
| `POST /reviews/:id/viewed` | `{seq}` (a non-negative integer) | `{review}`: sets `lastViewedSeq = max(old, min(seq, review.seq))`. Not activity: no `seq` bump, no `lastActivityAt` change, and an unchanged marker writes nothing (no `rev` bump, no SSE event). Allowed on a closed review. REST only | `INVALID_ARGUMENT`, `REVIEW_UNKNOWN` |
| `POST /reviews/:id/read` | `{threadId?}` (none = whole review) | `{review}` | `THREAD_UNKNOWN` |
| `GET /events` | | SSE | |
| `POST /mcp` | cc envelope | see [MCP](#mcp) | |

### Anchor checks

One implementation (`buildAnchor` in `src/threads.js`) serves `POST …/threads` and MCP `annotate`. Each refusal below is `INVALID_ARGUMENT`, worded in domain terms (a file, a side, a start line, an end line, a hunk), never key names; nothing is written.

| `anchor.kind` | Takes (besides `kind`) | Needs | Then |
|---|---|---|---|
| `lines` | `file side startLine endLine` | `file startLine` | `side` defaults to `new`, `endLine` to `startLine`; `FILE_NOT_IN_DIFF` `BINARY_FILE` `LINE_OUT_OF_RANGE` |
| `hunk` | `hunkId` | `hunkId` | stored as `lines` over the hunk; `HUNK_UNKNOWN` `BINARY_FILE` |
| `file` | `file` | `file` | `FILE_NOT_IN_DIFF`; any file in the diff, binary and too large included |
| `group` | `groupId` | `groupId` | a group of the current round: `GROUP_UNKNOWN`, `NO_GROUPS` on an uncommitted review; reads no snapshot |
| `review` | nothing | nothing | reads no snapshot, so it is written even while the diff is unreadable |

- Refused: no anchor; a `kind` missing or not one of the five; any key besides `kind` and what the kind takes, unknown keys included (present = not `undefined`; the refusal says what the kind takes); a key it needs missing (the refusal names only the missing ones).
- MCP passes its `side` through undefined when absent and the `annotate` schema declares no default for it, so `side` on a `file` anchor is refused rather than defaulted.

### SSE

`event: review` with data `{id, rev}` after every stored write, or `{id, deleted:true}` after a delete. The UI refetches the inbox on any event, and the review list on any event except one for a row at or below the `rev` it already shows. It defers refetches while the tab is hidden. A `: heartbeat` comment every 25 s. Uncommitted working-tree edits emit nothing: the UI re-fetches an uncommitted diff on focus (at most once per 5 s) or an interval.

### Submission delivery

1. The UI first shows the recap (`POST …/submissions/preview`). `POST …/submissions` (with the overall `note`, if any) creates the note thread and stores the prompt `pending` in one write, and returns its text.
2. The UI sends `text` to `recipient` through the cc bridge, then posts `{ok:true}` or `{ok:false, code}`.
3. `code` is the bridge's, stored verbatim: `INVALID_ARGUMENT`, `SESSION_UNKNOWN`, `SESSION_NOT_LIVE`, `SESSION_NOT_READY`, `SEND_FAILED`, `LOOKUP_FAILED`, `HOST_ERROR`. Any other value is refused `INVALID_ARGUMENT`.
4. Only `pending` or `failed` submissions accept a result (`SUBMISSION_NOT_PENDING` otherwise), so a failed one can be re-sent and re-reported. Without a bridge the UI shows the text and posts `{ok:true}` for "mark as sent".

### Context chip (bridge)

"Add to prompt" calls `ccBridge.setChip(sessionId, {title, data})` on the review's `recipient`. The method is optional (absent under an older cc and standalone, where the UI offers nothing).

- **Deadline:** `SET_CHIP_TIMEOUT_MS` (`frontend/src/lib/bridge.ts`); `setChipWithin` never rejects.
- **Result:** `{ok:true}` or `{ok:false, code}`. A deadline is `TIMEOUT`; a throw, a rejection or a malformed answer is `HOST_ERROR`; cc's own codes (`SESSION_NOT_LIVE`, `VIEW_ONLY`, `REQUEST_FAILED`, `INVALID_ARGUMENT`) pass through. Wording lives in `chipMessage` (`lib/refusals.ts`). Nothing is posted to the backend.
- **`title`:** `<basename>:start-end`, or `<basename>:n`; at most cc's `CHIP_TITLE_MAX` (`CC_CHIP_TITLE_MAX` in `lib/chip.ts`).
- **`data`:** `buildChip` (`lib/chip.ts`). Line 1 is one line, every untrusted part escaped: `<ref> (project P[, worktree W], review ID) — <what>`. `ref` is `[file:range](cc link)`, or the bare label when there is no link. A blank line, then a backtick fence (longer than any backtick run in the code) holding the code, then an optional truncation marker.
  - **New side:** `what` is `new side at <head sha[0..7]>` (`new side (working tree)` for an uncommitted review); the link is `http://cc.internal/#open/file/?project=…[&worktree=…]&path=<repo-relative>&line=n[&endLine=m]`.
  - **Old side:** `what` is `old side at <base sha[0..7]>; line numbers are that revision's`; the link carries no `line`.
  - **Hunk:** `what` is `hunk <header> (h:<id>), ` then the side text; the fence is `diff`.

## MCP

- Endpoint `/api/mcp`; tools are namespaced `code-review__<tool>` by cc. `inputSchema`s are flat (`type`, `enum`, `minLength`, `minimum`, `default`, `description`; an array's `items` carries only `type` and `description`, so `propose_groups` checks each group's shape itself). Each tool also declares an `outputSchema` in cc's validated subset (`type` incl. unions, `properties`, `required`, `additionalProperties` on every object, `items`, `enum`, `const`, `anyOf`, `description`); enums appear only on values the plugin's own state machine owns (`review.kind`/`status`, thread `status` and `state`, `anchor.kind`, verdicts, `FileState.status`, hunk and line kinds); free-form history strings (author `role`, thread `kind`/`severity`/`disposition`, submission `status`/`kind`/`code`, a retired group's `reason`) are plain strings. The definitions are in `conductor.plugin.json`.
- Envelope `{tool, arguments, caller:{sessionId, project}, format}`.
  - `format` `json` → `200 {structured}`: validates against the tool's `outputSchema`, complete, never truncated, no `ok`.
  - `format` `text`, absent or `null` → `200 {text}`: one prose string, no `meta`.
  - Any other `format`, or a missing `tool` → `400 {error}`; nothing runs.
  - Refusal in either format → `200 {error, code[, details]}`. `error` is the reason; `code` is a refusal code from the table at the top of this file; `details` is a plain object holding any fields a refusal carries beyond `code` and `reason`, and is omitted when there are none.
  - Unknown tool → `200 {error, code: TOOL_UNKNOWN}`.
  - An unexpected exception → `200 {error}` (no `code`).
- Header fields in text views (paths, labels, thread locations, hunk headers) have control characters stripped; code lines and message bodies are verbatim.
- Writes (`open_review`, `annotate`, `reply`, `propose_groups`, `refresh_review`) refuse `CALLER_UNKNOWN` without `caller.sessionId`.
- No tool sets a hunk or group verdict.
- **Trust:** `caller` comes from cc over unauthenticated loopback, so any local process can forge an agent identity, including posing as a thread's opener to close it (a question, clearing `mergeBlockers`, or a finding with a disposition), or a forged conductor identity (`caller.project` `.conduct`) that closes any open agent-opened thread, findings included. This is no wider than the REST surface, which already acts as the human. There is no token; one would need a cc change.

| Tool | Required | Result (json `structured`; text is the prose view) |
|---|---|---|
| `open_review` | | `{review:ReviewSummary & {link}, reused}`. Text: `opened review <id>` / `reused the open review <id>`, the rollup's three header lines, `link: <url>`, and its sync lines. Checkout: `project`+`worktree`; without `project`, `worktree` must be absent and the checkout is the caller's (`CHECKOUT_UNKNOWN` if cc does not know the caller); a conductor caller must name `project` (`INVALID_ARGUMENT`). Recipient: the caller. `author`: conductor callers only, range/commit only (else `INVALID_ARGUMENT`); `AUTHOR_UNKNOWN` if cc does not know the session. A reused review is returned unchanged. The creator is the caller; `seenByHuman:false`. |
| `get_review` | `review` | The complete rollup: `{review:ReviewSummary & {link}, files:[FileState] (no sig, viewed or hunkIds; binary and tooLarge flags included), guide:GuideView minus threads | null, reviewThreads:{open, resolved, outdated}}`. `guide` is null on uncommitted reviews; group thread bodies come from `list_threads`. An unreadable diff is `review.snapshotError`, not a refusal. Text: the three header lines, `link:`, a `history rewritten (sync): …` line when `synced` and a `history rewritten, review cannot follow (<code>): …` line when `followBlocked`, `review threads:` when there are any, the groups (header, one line per group, the ungrouped hunks by file; not on uncommitted reviews), then a per-file table (a row with a `submoduleNote` ends in ` · submodule contents not shown: <note>`), with `diff unavailable: <snapshotError>` (and no per-file table) when the diff is unreadable. |
| `list_threads` | `review` | `{review, counts, threads:[Thread & {anchorLines:[string]|null, link, messages:[Message & {ref, excerpts}]}]}`; `excerpts` come in three shapes: `{raw, path, startLine, endLine, lines:[{n, text}]}` (resolved), `{raw, path, startLine, endLine, error}` (the message's snapshot was unavailable; `error` names the code) and `{raw, error}` (that one citation failed); they are whole (the json view has no cap and no `truncated`). `status` default `open`; `owner` (`user` = human-opened, `agents` = agent-opened; absent = both; else `INVALID_ARGUMENT`); `counts` is the whole review's. Text: one block per thread, a `link:` line under its header; a file thread's header names `<path> (whole file)`, a group thread's `group g3` and a review thread's `the review`, with no code fence; a closed outdated thread's header reads `outdated · closed[ (<disposition>)]`; cited code inlined as `path#L… @<short sha | working tree>`, **text only:** cut at 80 lines (`MAX_EXCERPT_LINES` in `src/render.js`) with `… <k> more lines (L<a>-L<b>) not shown: read <path> lines <a>-<b> at <ref>`; unresolvable ones `(unresolved: …)`. |
| `get_hunk` | `review` + `hunk` or `file` | `{file, binary, tooLarge, hunks:[Hunk & {verdict (null on uncommitted), threadIds, groups}]}` with every numbered line; `file`+`line` picks the hunk covering that new-side line. Text: each hunk with old/new line gutters (its head ends `· groups g1, g3` when it is in any); a file-level hunk's head reads `(binary file: no lines)`, `(too large to diff: no lines)` or `(file-level change)`. |
| `annotate` | `review anchor kind body` | `{thread}`; `anchor`: `lines` (`file`+`startLine`[+`endLine`, `side`]), `hunk` (`hunk`), `file` (`file`), `group` (`group`: a group id), `review` (nothing else); the anchor checks below; `severity` required for a finding. Text: `started thread <id> · <kind>[/<severity>] · open · on <place>`. |
| `reply` | `review thread body` | `{thread}`; with `resolve:true`: `thread.resolveProposed:true` = proposed, `false` = closed (an agent-opened thread that is open, or outdated and not yet closed, closes for its opener or the conductor; an outdated one keeps `status: outdated` and gains `closed`; a resolved, closed outdated or user-opened thread never closes from an agent); a reply without `resolve` leaves the status alone. `disposition` only with `resolve` on a finding the caller opened, or any finding for a conductor (`INVALID_ARGUMENT` otherwise, and when a reply that closes a finding has none); nothing is posted on a refusal. Text: `replied on thread <id> (<message id>) · ` then `resolved (<disposition>)`, `closed (<disposition>)`, `resolution proposed to the human` or the status. |
| `propose_groups` | `review groups` | `{groups:[{id, order, title, hunkIds, verdict}], kept, retired, threadsOutdated, ungrouped:[hunkId]}`; `groups` is `[{title, description, hunks:[hunk id]}]` in reading order and replaces the round's list (`kept`: groups that matched an existing one by hunk set; `retired`: the others). Any session may call it (only `CALLER_UNKNOWN` without a caller); the proposer is recorded with its role. Refusals write nothing: `NO_GROUPS` `REVIEW_CLOSED` `HUNK_UNKNOWN` `GROUP_EMPTY` `BODY_TOO_LARGE` `INVALID_ARGUMENT` (not a list, a malformed or blank group, an unknown key, a hunk twice in a group, two groups with the same hunks). Text: `proposed <n> groups (kept, retired, threads outdated)`, one line per group, `ungrouped: h:<id> …` or `ungrouped: none`. |
| `refresh_review` | `review` | `{round, unchanged, hunks?, threads?, groups?, synced?, baseRemapped?, notFollowed?}` (the counts are absent when `unchanged`; the last three as in `POST …/refresh`). Text: `round <n> unchanged: …` or `round <n>: hunks … · threads … · groups …`, plus `history rewritten (sync) under the previous round` (and how the base went) when `synced`. |

Sub-shapes (`ReviewSummary`, `Thread`, `Hunk`, `FileState`, `GuideView`) are under [Shapes](#shapes). The MCP views drop the UI-only `sig`, `fileSig`, `viewed` and `hunkIds`.

## cc routes consumed

All through `CONDUCTOR_URL`. Each GET attempt times out after `CODE_REVIEW_CC_TIMEOUT_MS`; any failure there is `CONDUCTOR_UNAVAILABLE`, except the spawn-history route's, which `GET /sessions/:sessionId/places` logs and degrades past.

**Lookup cache** (`src/lookups.js`): the location, worktree-list and project-list answers are asked at most once per request and reused across requests for `CODE_REVIEW_LOOKUP_TTL_MS`. Only positive answers are kept (an unknown project is always asked again); a worktree missing from cached rows is asked again once before `CHECKOUT_UNKNOWN`; a checkout git then finds missing drops its project's cached answers.

**Retries** (`ccFetch` in `src/ccFetch.js`, at most `MAX_ATTEMPTS` requests, waiting `CODE_REVIEW_CC_RETRY_MS` × 3^(n-1) after attempt n):
- A GET retries a connection failure (`ECONNREFUSED`, `ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`) and a timeout once; a second timeout is final.
- Any HTTP answer is final, never retried: a non-2xx status, a non-JSON body.
- `POST /api/exec` retries only connection failures, and only when the call passes `readOnly` (see `git.js`); never a timeout or an answer.

**Operator log:** every `CONDUCTOR_UNAVAILABLE`, and each request that succeeded only after a retry (`outcome: "recovered"`), is a JSON line in `<store>/logs/cc.log` (`logPath` in `src/opsLog.js`) and on stderr. Fields: `at`, `code` or `outcome`, `route` (`<METHOD> <path>`), `elapsedMs`, `attempts`, `cause`, `reason`. The file rotates to `cc.log.1` past `LOG_MAX_BYTES`. A log write failure is reported on stderr and never changes the refusal.

| Route | Fields used |
|---|---|
| `GET /api/projects/:name/location` | `system`, `remoteId` (`null` = the provider's default target), `path`: every checkout lookup (review, diff, list, inbox, `/checkout`). cc reads it from the project's config, running no command. 404 with `code: PROJECT_UNKNOWN` = no such project; any other answer, a 404 without that code included, is `CONDUCTOR_UNAVAILABLE`. **code-review needs a cc that serves this route** (no fallback) |
| `GET /api/projects` | `name` only, and only for the plugin's own `GET /projects` (the picker). This route fans out git work per project in cc, so nothing else asks it |
| `GET /api/projects/:name/worktrees` | `worktreeName`, `worktreePath`, `branch`, `baseBranch`, `baseSha`, `baseWorktree?` (absent = forked from the main checkout) |
| `GET /api/instances` | `sessionId`, `project`, `status`, `title`, `displayLabel` (may be absent: a cc without it), `conducted`, `worktree.worktreeName`, `rootSessionId` (root of the spawn chain; live conducted workers only) |
| `GET /api/conductors/projects` | `[rootSessionId][].project`, `.lastSpawnAt`, `.worktrees` (absent or `null` = none recorded) |
| `POST /api/exec` | every git command and checkout read (`src/exec.js`). Sent: `system`, `remoteId` (omitted when `null`), `cwd: "/"`, `argv`, `env`, `stdinB64?`, `encoding: "base64"`, `timeoutMs`, `maxOutputBytes`. Read: `exitCode`, `stdout`, `stderr`; on a refusal `code`, `error`, `errno` |

**`POST /api/exec` refusals → code-review** (mapped in `exec` in `src/exec.js`, the only place cc's exec codes are read):

| cc answer | code-review |
|---|---|
| fetch fails (refused, reset, deadline `timeoutMs + min(10 s, timeoutMs)`) or a non-JSON body | `CONDUCTOR_UNAVAILABLE` (a refused or reset connection is retried first, for read-only commands only, up to `MAX_ATTEMPTS`) |
| 404 without a `code` (a cc that predates the route) | `CONDUCTOR_UNAVAILABLE`, reason naming `POST /api/exec` |
| `SYSTEM_UNREACHABLE` `REMOTE_NOT_FOUND` `SYSTEM_NOT_REGISTERED` `SYSTEM_NO_PROVIDER` `SYSTEM_NO_REMOTES` `SYSTEMS_UNAVAILABLE` | `SYSTEM_UNREACHABLE` (reason carries cc's code and error) |
| `EXEC_TIMEOUT` | `GIT_TIMEOUT` |
| `EXEC_OUTPUT_TOO_LARGE` | `DIFF_TOO_LARGE` |
| `EXEC_SPAWN_FAILED` | `GIT_UNAVAILABLE` (reason carries the errno) |
| anything else (`INVALID_ARGUMENT`, `CWD_NOT_ABSOLUTE`, express's 413, a 5xx) | a plain error: `500 INTERNAL` |

- A session is live unless `status` is `exited` or `crashed`. The conductor is the session whose `project` is `.conduct`.
- The `sessionIds` lists on the other cc routes are not liveness-filtered and are not used.
- cc stores no session role, so author/reviewer/conductor is derived per review.

## UI routes

The page keeps its state in the query string (`?…`, never the hash) and writes it with `history.pushState`; cc's `navigate` message arrives as `popstate`. Unknown parameters are dropped, except cc's row-menu params (see Row menu), which are read and then replaced.

| Param | Meaning |
|---|---|
| `project` | The checkout's project; absent = not chosen |
| `worktree` | Worktree name; absent = main checkout |
| `review` | Review id |
| `file` | A path in the diff, or a cited path outside it |
| `side` | `old` or `new`, for `lines` (default `new`) |
| `lines` | `10` or `10-20`: highlight, scroll to, and expand context to reach it |
| `thread` | Focused thread: scrolled to, marked read |
| `hunk` | With `file`: `undecided` lands on that file's first pending hunk (focused, scrolled under the header) once per arrival; any other value is dropped by the parser. A routed `thread` or `lines` wins. Overview's **Review next undecided hunk** writes it. Cleared by leaving the file, by a file change and by a review-scoped reset |
| `commit` | Range reviews: commit-filter view (read-only) |
| `round` | Range reviews: past-round view (read-only), a positive integer; ignored with `commit`, dropped when it names the current round or a later one. Focusing a thread there marks nothing read |
| `compare` | Range reviews: round comparison (read-only), `A..B` of positive integers. Ignored with `commit`; beats `round` (which is dropped); dropped when the review is not a range review, `A` ≥ `B`, or `B` is past the current round. There `side=old` means round A's lines and `new` round B's |
| `need` | With `view=threads`: `needs-you`, `unsent` or `waiting`. The Threads tab selects All, open, any owner, and lists only the threads whose `state` is in that group (`stateGroup` in `frontend/src/lib/threadState.ts`: `awaiting-human` and `verify-resolution` → `needs-you`, `unsent` → `unsent`, `awaiting-agent` → `waiting`). Any other value is dropped by the parser; any other filter choice in the panel clears it (replace); a review-scoped reset clears it |
| `step` | With `view=guided`: a group id of the current round or a retired one (`g<n>`), or `other` (the hunks in no group); absent = the first step. Anything else is dropped by the parser. Step moves (Next, Previous, a step-list click, a retired group) use `pushState`, so Back returns to the previous step; tab switches stay `replace`. An id naming no step is replaced out. Pane state like `view`: leaving the open file keeps it, a review-scoped reset clears it |
| `range` | With `view=new`: prefill a range review, `<BASE>...<HEAD>` or `<BASE>..<HEAD>` (see New review links). Kept raw by the parser; cleared with the dialog and by every review-scoped reset |
| `sha` | With `view=new`: prefill a one-commit review of that ref or sha. As `range` otherwise |
| `view` | Outside a review: `new` (New review dialog) or `inbox` (the side pane's Inbox tab; absent = Checkout, written with `replace`; session following keeps it). Inside one, the side pane's tab: `files`, `guided`, `threads` or `history` (History only on range reviews; Guided only where the review has a live guide with groups or an offer, so not on uncommitted reviews or in a round view, comparison or commit filter; elsewhere each shows Files); absent = the review's default tab: Guided when it opened with groups and no file, else Files (decided once per visit, never written). `files` is the saved Files choice. `overview` shows the overview on a phone (wide layouts show it whenever no file is open and the pane tab is not Guided; the pane stays on Files); a past round, comparison or commit filter has no overview. Tab clicks write it with `replace`; every other in-review navigation keeps it; opening or leaving a review clears it |

**Links.** MCP results carry absolute links (a `link` field in json, a `link:` line in text) on cc's fake host `http://cc.internal` (`CC_ORIGIN` in `src/links.js`). cc opens each one in its plugin view, or in the plugin dock when that is showing. Each link opens the review or a thread.
- Format: `http://cc.internal/#plugin/<manifest id>/?<route>`; values are encoded as `URLSearchParams` does, keys follow the route serialiser's order.
- Review: `project`, `worktree` (when set), `review`. `project` is always present so a fresh load does not follow the session's checkout instead.
- Thread: the review keys plus the route `ThreadCard`'s Focus uses (`threadPlace`).

| Anchor | Thread status | Extra keys |
|---|---|---|
| `lines` | open, resolved | `file`, `side`, `thread` (no `lines`) |
| `lines` | outdated, anchor on the new side | `compare=R..R+1`, `file`, `side=old`, `lines`, `thread` (R = `anchor.round`) |
| `lines` | outdated, anchor on the old side | `round=R`, `file`, `side=old`, `lines`, `thread` |
| `file` | open, resolved | `file`, `thread` |
| `file` | outdated | `round=R`, `file`, `thread` (the round view it last sat in) |
| `review` | any | `view=threads`, `thread` |
| `group` | any | `view=guided`, `step=<groupId>`, `thread` (a retired group's id lands on its retired view; an open file and any `round`/`compare`/`commit` are left) |

**New review links.** A link opens the New review dialog prefilled; the human still picks the recipient and clicks Open review (nothing is created from a link, and no URL key sets the recipient).
- Format: `#plugin/code-review/?project=<P>[&worktree=<W>]&view=new&range=<BASE>...<HEAD>` (`..` means the same) or `…&view=new&sha=<COMMIT>`. `project` is required; values are encoded as `URLSearchParams` does, keys in the route serialiser's order (`project, worktree, …, view, step, need, range, sha`).
- `range` splits at the first `...`, else the first `..` (`parsePrefill` in `frontend/src/lib/prefill.ts`). Either form is a range review of `BASE..HEAD` diffed from `merge-base(BASE, HEAD)`. Each side is a ref or a full or abbreviated sha, resolved through `GET /checkout/commit`.
- `<HEAD>` must resolve to the checkout's current HEAD: a range review always ends there.
- A base equal to one of the checkout's fork-point refs selects that radio, so the review's base stays the ref; any other base selects Another commit with the resolved full sha.
- `sha` selects One commit with the resolved full sha (reviewed against its first parent).
- A link that cannot be used leaves the dialog's defaults (Range, nearest fork point) and shows an alert saying why: both `range` and `sha`, a `range` without `..`, an empty side, a `BAD_REF`/`REF_UNKNOWN` refusal, or a head other than HEAD. An unknown project or worktree shows its refusal and disables Open review.
- `review` in the same URL wins (the review opens, not the dialog).

**Row menu (code-conductor).** The manifest's `menuItems` put **Show reviews** in cc's project-row and worktree-row ⋮ menus (`label: "Show reviews"`, `scope: "project"` / `"worktree"`, `path: "/"`). A click opens the page with cc's params (cc's `SCOPE_PARAMS`; `MENU_PARAMS` in `frontend/src/lib/route.ts`):

| Param | Meaning |
|---|---|
| `ccProject` | Project name; absent or empty = none named (refused with a toast, no request) |
| `ccWorktree` | Worktree name; absent or empty = the main checkout (project row) |

- Read on load and on every `popstate` (`useMenuTarget` in `frontend/src/features/layout/useMenuTarget.ts`); never route keys.
- While they are in the URL the page keeps its current route (`read` in `route.ts`), then replaces them with that route (`replace`) before validating.
- Validated through `GET /checkout/lookup`, with `GET /inbox` fetched in parallel; both are GETs and nothing else is requested or stored.
- Landing (`menuLanding` in `frontend/src/lib/menuTarget.ts`), written with `replace` from the lookup's names: exactly one open inbox review of that checkout → `project`, `worktree`, `review`; else `project`, `worktree` (the Checkout tab, its list reset to This checkout / Open).
- A refusal or failed request toasts (`menuFailure`) and keeps the route. Only the newest target lands when two overlap.
- A navigation made while the requests are in flight (the URL no longer matches the one left by the strip: the user picks a checkout or opens a review, a link steers the page) abandons the click: it neither lands nor toasts, whether the requests then succeed or fail.

**Open in code-git.** Built by `frontend/src/lib/codeGit.ts`; shown only when embedded (a bridge and a readable `window.top`) and `GET /integrations` names code-git.
- Link: an `<a target="_top">` whose href is cc's current path and query plus `#plugin/<code-git id>/<subpath>`, so following it is a fragment navigation of cc's top document (no reload) that cc's hash router opens as code-git's view.
- Subpath, keys in this order, values encoded as `URLSearchParams` does:

| Subpath | code-git opens |
|---|---|
| `?project=<P>[&worktree=<W>]` | the checkout's tab |
| `…&commit=<full sha>` | the tab, with that commit selected |
| `…&commit=<full sha>&path=<repo-relative path>` | the tab, with that file's history at that commit |

- `path` only with `commit`; `commit` is always a full sha. code-git reads these on load and on `popstate`.
- Limitation: cc does not record the jump as one of its own view visits, so closing code-git's view (Escape or close) goes to the session, not back to the review; the browser's Back returns to the review.

**Open in editor.** Built by `editorLink` (`frontend/src/lib/editorLink.ts`) with `ccLink` (`frontend/src/lib/ccLink.ts`, which owns the encoding); shown only with a cc bridge, which intercepts a plain click.
- Link: `http://cc.internal/#open/file/?project=<P>[&worktree=<W>]&path=<repo-relative path>[&line=<n>[&endLine=<m>]]`, lines on the new side (`hunkSpan`).

| Case | Sent |
|---|---|
| exact | `line`, and `endLine` when the range is longer than one line |
| near | `line` only (the range's start) |
| no new-side line | neither |

- **Exact** (`useEditorPlace`, `frontend/src/state/editorPlace.ts`): an uncommitted review; or `GET /checkout` has `headSha` equal to the shown head (`shownHeadSha`) and `dirty` false, and its last read succeeded. No link when `checkoutGone` (the checkout is then not read), when `exists` is false, or when `GET /checkout` refuses with `PROJECT_UNKNOWN` or `CHECKOUT_UNKNOWN`; any other refusal is near. `headMoved` is not used: it is always false on a commit review.

**Citation links.** A message citation (`path#L10-L20`) renders as `?<route>&file=<path>&side=new&lines=10-20`, built from the route serialiser, never from the message text. Inside a comparison it also sets `round=<the message's round>` and clears `compare`. Paths that start with `/` or contain a `..` segment are left as text, like the backend's citation resolver. A markdown link whose destination is a listed citation (`[label](path#L10-L20)`) renders the same route link, labelled by its label.
