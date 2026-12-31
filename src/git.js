import { randomBytes } from 'node:crypto';
import { exec, EXEC_MAX_OUTPUT_BYTES, UNREACHABLE } from './exec.js';
import { Refusal } from './refusals.js';

export const MAX_DIFF_BYTES = 64 * 1024 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_UNTRACKED_FILES = 500;
/**
 * Cap on the restage paths not listed untracked (ignored `rm --cached` paths) that are found on disk, each costing git
 * processes. One over the file size cap counts too, and is then tooLarge.
 */
export const MAX_UNLISTED_RESTAGE = 200;

// Pinned so user git config (external diff, textconv, prefixes, relative paths, submodule format) cannot change the parsed
// shape, nor a repository's `ignore` setting hide a submodule's reference row.
export const DIFF_FLAGS = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--full-index', '-M', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--submodule=short', '--ignore-submodules=none'];

// GIT_OPTIONAL_LOCKS=0 stops `status` from refreshing .git/index, but `git diff <commit>` still rewrites it;
// working-tree diffs therefore run against a private index copy (see SCAN).
// An overlay on the target's own environment, on every call (scripts included).
const BASE_ENV = { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };

// fsmonitor off on every call: with core.fsmonitor=true even `git status` starts a detached daemon that writes into .git.
// splitIndex off on every call: with core.splitIndex=true, writing the private index writes a new `sharedindex.*` into
// the real .git; off, git still reads an existing split index and writes the private one whole.
// Hooks off on every call: writing the private index (a diff's stat refresh, `update-index`) runs the repo's
// `post-index-change`; `/dev/null` is no directory, so no hook is found.
// Signature display off on every call: with log.showSignature=true, `log` runs the repo's `gpg.program`.
// (A clean/smudge filter named by the reviewed repo's own .gitattributes still runs on working-tree paths.)
const BASE_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', '-c', 'core.hooksPath=/dev/null', '-c', 'log.showSignature=false'];
// Every script that runs git spells it `${GIT}`, never a bare `git`: `cleanArgv` recognises a git-running script by
// this string and only then prepends the `command -v git` guard (`NEED_GIT`), which turns a missing git into GIT_UNAVAILABLE.
const GIT = `git ${BASE_ARGS.join(' ')}`;

// Variables in the target's own environment that move where git reads or writes a repository's data (git's
// \`rev-parse --local-env-vars\`, plus GIT_NAMESPACE). An inherited one would point a read at another repo, or (an
// alternate) let a private-index write find, and so freshen, the real store. Most are not inert when empty, so every
// command unsets them before anything else (\`call\`), and the scripts set only their own.
const GIT_LOCATION_VARS = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];
// Variables in the target's own environment that make git write trace output to a file (git's documented
// GIT_TRACE* and GIT_TRACE2* family): an inherited one would make a read write wherever it points, the tree included.
const GIT_TRACE_VARS = ['GIT_TRACE', 'GIT_TRACE_BARE', 'GIT_TRACE_CURL', 'GIT_TRACE_CURL_NO_DATA', 'GIT_TRACE_FSMONITOR', 'GIT_TRACE_PACK_ACCESS',
  'GIT_TRACE_PACKET', 'GIT_TRACE_PACKFILE', 'GIT_TRACE_PERFORMANCE', 'GIT_TRACE_REDACT', 'GIT_TRACE_REFS', 'GIT_TRACE_SETUP', 'GIT_TRACE_SHALLOW',
  'GIT_TRACE_WORKING_TREE_ENCODING', 'GIT_TRACE2', 'GIT_TRACE2_BRIEF', 'GIT_TRACE2_CONFIG_PARAMS', 'GIT_TRACE2_DST_DEBUG', 'GIT_TRACE2_ENV_VARS',
  'GIT_TRACE2_EVENT', 'GIT_TRACE2_EVENT_BRIEF', 'GIT_TRACE2_EVENT_NESTING', 'GIT_TRACE2_MAX_FILES', 'GIT_TRACE2_PARENT_NAME', 'GIT_TRACE2_PARENT_SID',
  'GIT_TRACE2_PERF', 'GIT_TRACE2_PERF_BRIEF', 'GIT_TRACE2_REDACT'];
const CLEAN_ENV = `unset ${[...GIT_LOCATION_VARS, ...GIT_TRACE_VARS].join(' ')}`;

// Exit code of a command whose git cannot be found on the target: one sh never uses for its own errors, and distinct
// from a script's other tools going missing (126/127, which stay loud errors). Mapped to GIT_UNAVAILABLE, as cc's
// EXEC_SPAWN_FAILED is when git is the command itself.
const GIT_MISSING = 12;
const NEED_GIT = `command -v git >/dev/null 2>&1 || exit ${GIT_MISSING}`;

/**
 * `argv` with the git location and trace variables unset first: scripts get it as their first line, git runs under an sh
 * that unsets them. Anything that runs git checks first that it can (`GIT_MISSING`). Whether it runs git: `{argv, git}`.
 */
const cleanArgv = (argv) => {
  if (argv[0] === 'sh' && argv[1] === '-c') {
    const git = argv[2].includes(GIT);
    return { git, argv: ['sh', '-c', `${CLEAN_ENV}\n${git ? `${NEED_GIT}\n` : ''}${argv[2]}`, ...argv.slice(3)] };
  }
  if (argv[0] === 'git') return { git: true, argv: ['sh', '-c', `${CLEAN_ENV}\n${NEED_GIT}\nexec "$@"`, 'sh', ...argv] };
  return { git: false, argv };
};

// Paths per batched script call, well under any ARG_MAX.
const SIZE_CHUNK = 200;
/** Path bytes passed to one script call; past this, a list of paths is split (or, for untracked files, handed on). */
export const ARGV_BUDGET = 256 * 1024;
const UNTRACKED_CHUNK = 100;

const REF_RE = /^[A-Za-z0-9._\/@{}^~-]+$/;
// A (possibly abbreviated) hex object name.
const OID_RE = /^[0-9a-f]{4,64}$/;

/** Throws BAD_REF unless `x` is a plain ref/sha that cannot be read as an option. */
export function checkRef(x) {
  if (typeof x !== 'string' || !REF_RE.test(x) || x.startsWith('-')) throw new Refusal('BAD_REF', `not a valid ref: ${JSON.stringify(x)}`);
  return x;
}

/** Single-quotes `s` for a POSIX sh script. */
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

// `bytes`: stdout stays a Buffer (scripts whose output is sliced by byte lengths).
async function call(place, argv, what, { input, ok = [0], maxBuffer = MAX_DIFF_BYTES, env, readOnly, bytes = false } = {}) {
  const clean = cleanArgv(argv);
  const r = await exec(place, clean.argv, { env: { ...BASE_ENV, ...place.env, ...env }, stdin: input, maxOutputBytes: maxBuffer, readOnly });
  if (clean.git && r.code === GIT_MISSING) {
    throw new Refusal('GIT_UNAVAILABLE', `git could not start on ${place.system}${place.remoteId ? `/${place.remoteId}` : ''} (not found)`);
  }
  const stdout = bytes ? r.stdout : r.stdout.toString('utf8');
  const stderr = r.stderr.toString('utf8');
  if (ok.includes(r.code)) return { code: r.code, stdout, stderr };
  throw Object.assign(new Error(`${what} failed: ${stderr.trim() || `exit ${r.code}`}`), { exitCode: r.code, stderr });
}

// A place with `gitDir: true` is a git directory read without a worktree (a submodule's store under `modules/`). Both paths
// are given because its `core.worktree` may name a directory that is gone, which fails every git command run in it.
const GIT_DIR_ARGS = ['--git-dir=.', '--work-tree=.'];
// In the script, not the environment: `cleanArgv` unsets the inherited variables before the script's first line.
const GIT_DIR_ENV = 'GIT_DIR=. GIT_WORK_TREE=.; export GIT_DIR GIT_WORK_TREE\n';

/**
 * Runs git in the checkout at `place` ({system, remoteId, path}, and for a submodule `gitDir` and `env`, merged over the
 * base environment). Resolves {code, stdout}; exit codes outside `ok` throw an Error carrying stderr.
 */
export const run = (place, args, opts) => call(place, ['git', ...BASE_ARGS, '-C', place.path, ...(place.gitDir ? GIT_DIR_ARGS : []), ...args], `git ${args[0]}`, opts);

/** Runs a POSIX sh `script` on `place`'s system with `$1` = the checkout path and `args` after it. Same contract as `run`. */
export const sh = (place, script, args = [], opts) => call(place, ['sh', '-c', `${place.gitDir ? GIT_DIR_ENV : ''}${script}`, 'sh', place.path, ...args], 'sh script', opts);

// Only a command that writes nothing may use these: they let cc's transport failures be retried. `run` and `sh` never retry.
const read = (place, args, opts) => run(place, args, { ...opts, readOnly: true });
const readSh = (place, script, args, opts) => sh(place, script, args, { ...opts, readOnly: true });

const out = async (place, args, opts) => (await read(place, args, opts)).stdout.trim();

// C-quoted so a path with a newline, quote, backslash or leading '#' stays one entry (git unquotes entries starting with ").
const cQuote = (p) => `"${[...Buffer.from(p)].map((b) => {
  if (b === 0x22 || b === 0x5c) return `\\${String.fromCharCode(b)}`;
  return b < 0x20 || b >= 0x7f ? `\\${b.toString(8).padStart(3, '0')}` : String.fromCharCode(b);
}).join('')}"`;

// Exit code of a script that finds no checkout path: one sh never uses for its own errors (dash exits 2 on a syntax or
// arithmetic error, 126/127 on a command it cannot run, 128+ on a signal), so such a failure is never read as "gone".
const PATH_MISSING = 10;
// Exit code of a FINISH that succeeded but whose trap could not remove its private dir: the output stands, the leak is warned.
const DIR_LEFT = 11;
// What a trap prints on stderr when it cannot remove its private dir.
const LEFT_MARK = 'code-review: private index dir left behind';
// Exit code of a script: git cannot read the index, or (SCAN) it is not a regular file. INDEX_UNREADABLE.
const INDEX_ODD = 14;
// After a git command that reads the index failed: INDEX_ODD when git cannot read the index though it can use the
// repository (`rev-parse --git-dir` reads no index; it fails too on dubious ownership or a broken config), else exit 8.
const INDEX_OR_FAIL = `{ ! ${GIT} ls-files >/dev/null 2>&1 && ${GIT} rev-parse --git-dir >/dev/null 2>&1 && exit ${INDEX_ODD}; exit 8; }`;

// Every script enters the checkout first; `$1` is its path.
const CD = 'cd -- "$1" || exit 3; shift';

// The temp base: `${TMPDIR:-/tmp}` must be absolute, free of line terminators (before and after resolving), exist, and
// resolve outside both the checkout and its common git dir (exit 7 otherwise), checked before anything is created.
// Leaves `t` (the resolved base), `r` (the checkout, resolved), `i` and `o` (the absolute index and objects paths).
const NO_EOL = `case $t in *'\n'*|*'\r'*) exit 7 ;; esac`;
const TEMP_BASE = `t=\${TMPDIR:-/tmp}
case $t in /*) ;; *) exit 7 ;; esac
${NO_EOL}
t=$(cd -- "$t" && pwd -P) || exit 7
${NO_EOL}
r=$(pwd -P) || exit 3
c=$(${GIT} rev-parse --git-common-dir) || exit 4
c=$(cd -- "$c" && pwd -P) || exit 4
case $t/ in "$r"/*|"$c"/*) exit 7 ;; esac
i=$(${GIT} rev-parse --git-path index) || exit 4
o=$(${GIT} rev-parse --git-path objects) || exit 4
case $i in /*) ;; *) i=$PWD/$i ;; esac
case $o in /*) ;; *) o=$PWD/$o ;; esac`;

const DIFF = DIFF_FLAGS.map(shq).join(' ');
// A working-tree diff asks `git status` in each submodule, where this setting could hide one that only has untracked files.
const TREE_DIFF = `-c status.showUntrackedFiles=normal ${DIFF}`;

// First call of an uncommitted snapshot. $1 the checkout, $2 the private dir id, $3 the diff limit, $4 the output cap, $5 the
// commit or tree to diff against ('' = HEAD, or the empty tree on an unborn branch).
// Makes `<base>/cr-index-<id>` with a copy of the index carrying the original's exact times (`touch -r`, so git's
// racy-clean decisions on it are the original's own; a missing index is not copied), diffs the working tree against
// that base on the copy and lists untracked paths. Removes the dir on every failure after creating it.
// Prints "<dir>\0<objects>\0<base>\0<tracked bytes>\0<others bytes>\0", then the tracked diff and the `ls-files -z` list.
const SCAN = `[ -e "$1" ] || exit ${PATH_MISSING}
cd -- "$1" || exit 3
x=$2 max=$3 cap=$4 h=$5
${TEMP_BASE}
[ -n "$h" ] || h=$(${GIT} rev-parse --verify --quiet 'HEAD^{commit}') || h=$(${GIT} hash-object -t tree --stdin </dev/null) || exit 4
d=$t/cr-index-$x
mkdir -m 700 -- "$d" || exit 5
trap 'rm -rf -- "$d" || echo "${LEFT_MARK}" >&2' EXIT
mkdir -p "$d/objects/info" || exit 6
if [ -e "$i" ] || [ -L "$i" ]; then
  { [ -f "$i" ] && [ ! -L "$i" ]; } || exit ${INDEX_ODD}
  { cp -P -- "$i" "$d/index" && touch -r "$i" "$d/index"; } || exit 6
fi
GIT_INDEX_FILE=$d/index; export GIT_INDEX_FILE
${GIT} ${TREE_DIFF} "$h" > "$d/tracked" || ${INDEX_OR_FAIL}
${GIT} ls-files --others --exclude-standard -z > "$d/others" || exit 8
a=$(($(wc -c < "$d/tracked"))) && b=$(($(wc -c < "$d/others"))) || exit 8
[ "$a" -le "$max" ] && [ "$b" -le "$max" ] && [ $((a + b + 65536)) -le "$cap" ] || exit 9
trap - EXIT
printf '%s\\0%s\\0%s\\0%s\\0%s\\0' "$d" "$o" "$h" "$a" "$b"
cat -- "$d/tracked" "$d/others"`;

// Second and last call; removes the private dir however it ends. $1 the checkout, $2 the dir, $3 the C-quoted objects
// path (alternates entry, written only when restaging), $4 head, $5 the file size cap, $6 the untracked budget, $7 the
// diff limit, $8 the output cap, $9 the restage count R, then the untracked count U, the count L of restage paths listed
// untracked (they come first), the cap on the others that are on disk, R restage paths, U untracked paths,
// and prefetch items (`n<path>` working tree, `o<path>` at head). One meta line per argument, in order:
// restage `-` not on disk, `C` past that cap, `O` over the size cap, `F` git could not stage it, `S` staged (then the tracked diff is redone);
// untracked `-` vanished, `<size>` over the cap, `<size> D` deferred (once one is, all later ones are), `<size> d` diffed;
// prefetch `-` absent, `L` read it lazily, `<bytes>` its content follows.
// Prints "<meta bytes>\0<tracked>\0<untracked>\0<prefetch>\0", then the four parts.
const FINISH = `d=$2
trap 'e=$?; rm -rf -- "$d" || { echo "${LEFT_MARK}" >&2; [ "$e" -ne 0 ] || exit ${DIR_LEFT}; }' EXIT
cd -- "$1" || exit 3
alt=$3 h=$4 max=$5 budget=$6 maxd=$7 cap=$8 n=$9
shift 9
u=$1 listed=$2 most=$3
shift 3
r=$(pwd -P) || exit 3
GIT_INDEX_FILE=$d/index; export GIT_INDEX_FILE
: > "$d/meta" && : > "$d/tracked" && : > "$d/untracked" && : > "$d/pre" || exit 6
size() { l=$(ls -ldn -- "./$1" 2>/dev/null) || return 1; s=$(printf '%s\\n' "$l" | awk 'NR==1{print $5}'); case $s in ''|*[!0-9]*) s=0 ;; esac; }
# Whether $1 is a file or symlink of this checkout: a relative path with no \`.\`, \`..\` or \`.git\` component (a HEAD tree
# can name any), reached through no symlinked directory and no nested repository. The first test reads no disk.
ondisk() {
  case /$1/ in //*|*/./*|*/../*|*/.[gG][iI][tT]/*) return 1 ;; esac
  [ -f "./$1" ] || [ -L "./$1" ] || return 1
  q=$1
  while case $q in */*) true ;; *) false ;; esac; do q=\${q%/*}; [ ! -L "./$q" ] && [ ! -e "./$q/.git" ] || return 1; done
}
# The blob and mode \`update-index --add\` would record for $1 (whose \`ls -ldn\` line size() left in $l): a symlink's target
# (unfiltered), else the file through its filters; 100755 when the owner may execute it and core.filemode holds. Written
# with -w while the private object dir has no alternates, so it lands there and the real store is never asked (or freshened).
# --path: a filter's %f gets the path as \`git add\` passes it, not the \`./\` form.
blob() {
  case $l in
  l*) mode=120000; lt=$(readlink -- "./$1" && echo .) || return 1; lt=\${lt%.}; lt=\${lt%?}
      sha=$(printf '%s' "$lt" | ${GIT} hash-object -w --stdin 2>/dev/null) ;;
  -*) mode=100644; [ "$fm" = true ] && case $l in ???[xs]*) mode=100755 ;; esac
      sha=$(${GIT} hash-object -w --path="$1" -- "./$1" 2>/dev/null) ;;
  *) return 1 ;;
  esac
}
fm=true
if [ "$n" -gt 0 ]; then
  GIT_OBJECT_DIRECTORY=$d/objects; export GIT_OBJECT_DIRECTORY
  fm=$(${GIT} config --bool --get core.filemode) || fm=true
fi
: > "$d/stage" || exit 6
k=0 j=0
for f; do [ "$k" -lt "$n" ] || break; k=$((k + 1))
  if ! ondisk "$f"; then echo -
  elif [ "$k" -gt "$listed" ] && { j=$((j + 1)); [ "$j" -gt "$most" ]; }; then echo C
  elif ! size "$f"; then echo -
  elif [ "$s" -gt "$max" ]; then echo O
  elif blob "$f"; then echo "$mode $sha"
  else echo F; fi >> "$d/stage"
done
# Now HEAD's objects must resolve (staging, the redone diff): the real store joins as the alternate.
[ "$n" -eq 0 ] || printf '%s\\n' "$alt" > "$d/objects/info/alternates" || exit 6
staged=
exec 3< "$d/stage"
while [ "$n" -gt 0 ]; do f=$1; shift; n=$((n - 1)); read -r m sha <&3
  case $m in
  -|C|O|F) echo "$m" ;;
  *) if ${GIT} update-index --add --cacheinfo "$m" "$sha" "$f" 2>/dev/null; then echo S; staged=1; else echo F; fi ;;
  esac >> "$d/meta"
done
exec 3<&-
[ -z "$staged" ] || ${GIT} ${TREE_DIFF} "$h" > "$d/tracked" || exit 8
sum=0 defer=
while [ "$u" -gt 0 ]; do f=$1; shift; u=$((u - 1))
  if ! size "$f"; then echo -
  elif [ "$s" -gt "$max" ]; then echo "$s"
  elif [ -n "$defer" ] || { [ "$sum" -gt 0 ] && [ $((sum + s)) -gt "$budget" ]; }; then defer=1; echo "$s D"
  else ${GIT} ${DIFF} --no-index -- /dev/null "$f" >> "$d/untracked"; e=$?; [ "$e" -le 1 ] || exit 8; sum=$((sum + s)); echo "$s d"; fi >> "$d/meta"
done
pre=0
for a; do p=\${a#?}
  case $a in
  n*) f=$(realpath "./$p" 2>/dev/null && echo .); e=$?
      if [ "$e" -ge 126 ]; then echo L >> "$d/meta"; continue; fi
      f=\${f%.}; f=\${f%?}
      if [ "$e" -ne 0 ] || ! case $f in "$r"/*) true ;; *) false ;; esac || [ ! -f "$f" ]; then echo - >> "$d/meta"; continue; fi
      head -c "$((max + 1))" -- "$f" > "$d/one" || { echo L >> "$d/meta"; continue; } ;;
  o*) k=$(${GIT} cat-file -t "$h:$p" 2>/dev/null) || { echo - >> "$d/meta"; continue; }
      [ "$k" = blob ] || { echo L >> "$d/meta"; continue; }
      s=$(${GIT} cat-file -s "$h:$p" 2>/dev/null) && [ "$s" -le "$max" ] || { echo L >> "$d/meta"; continue; }
      ${GIT} cat-file blob "$h:$p" > "$d/one" || { echo L >> "$d/meta"; continue; } ;;
  esac
  s=$(($(wc -c < "$d/one")))
  if [ "$s" -gt "$max" ] || [ $((pre + s)) -gt "$budget" ]; then echo L >> "$d/meta"; continue; fi
  cat -- "$d/one" >> "$d/pre" && pre=$((pre + s)) && echo "$s" >> "$d/meta" || exit 8
done
m=$(($(wc -c < "$d/meta"))) t2=$(($(wc -c < "$d/tracked"))) ud=$(($(wc -c < "$d/untracked")))
[ "$t2" -le "$maxd" ] && [ "$ud" -le "$maxd" ] && [ $((m + t2 + ud + pre + 256)) -le "$cap" ] || exit 9
printf '%s\\0%s\\0%s\\0%s\\0' "$m" "$t2" "$ud" "$pre"
cat -- "$d/meta" "$d/tracked" "$d/untracked" "$d/pre"`;

// Best-effort removal of `<base>/cr-index-<id>` ($2) when a SCAN's outcome is unknown (the exec itself failed).
const REMOVE_BY_ID = `t=\${TMPDIR:-/tmp}; case $t in /*) ;; *) exit 0 ;; esac
t=$(cd -- "$t" && pwd -P) || exit 0
rm -rf -- "$t/cr-index-$2"`;

const ID_RE = /^[0-9a-f]{24}$/;

/** Structurally a private index dir: absolute, no `..` segment, basename `cr-index-*`. Any byte else is allowed. */
const isTempDir = (d) => typeof d === 'string' && d.startsWith('/') && !d.split('/').includes('..')
  && d.slice(d.lastIndexOf('/') + 1).startsWith('cr-index-') && d.length > d.lastIndexOf('/') + 'cr-index-'.length + 1;

// What a scan or finish may print, given its diff limit: both diffs, the prefetch budget and headers.
const outputCap = (maxDiffBytes) => Math.min(2 * maxDiffBytes + 64 * 1024, EXEC_MAX_OUTPUT_BYTES);

const TEMP_TEXT = {
  5: (place) => `could not create a private index dir in TMPDIR on ${place.system}`,
  6: (place) => `could not prepare the private index in TMPDIR on ${place.system} (creating its objects dir or copying the index failed)`,
  7: (place) => `TMPDIR on ${place.system} is not an existing absolute directory outside the checkout and its git dir`,
};

const indexUnreadable = (path) => new Refusal('INDEX_UNREADABLE', `git cannot read the index of ${path} (damaged, not a regular file, or a split index whose shared index file is missing or damaged)`);

/** `count` NUL-terminated byte lengths (or fields) off the front of `buf`: [fields, rest]. */
function header(buf, count) {
  const fields = [];
  let at = 0;
  for (let k = 0; k < count; k++) {
    const end = buf.indexOf(0, at);
    if (end < 0) throw new Error(`sh script printed a malformed header (${count} fields expected)`);
    fields.push(buf.subarray(at, end).toString('utf8'));
    at = end + 1;
  }
  return [fields, buf.subarray(at)];
}

/** Splits `buf` into parts of the given byte lengths; they must cover it exactly. */
function parts(buf, lengths) {
  const out = [];
  let at = 0;
  for (const n of lengths.map(Number)) {
    out.push(buf.subarray(at, at + n));
    at += n;
  }
  if (at !== buf.length) throw new Error(`sh script printed ${buf.length} bytes after its header, ${at} announced`);
  return out;
}

// A script's trap could not remove its private dir (LEFT_MARK on stderr): it sits in the target's tmp, never in the tree.
const warnLeft = (place, dir) => console.warn(`code-review: could not remove the private index dir ${dir} on ${place.system} (the script's cleanup failed)`);

async function removeById(place, id) {
  await sh(place, REMOVE_BY_ID, [id]).catch((e) => {
    console.warn(`code-review: could not remove the private index dir cr-index-${id} on ${place.system}: ${e.message}`);
  });
}

/** Best-effort removal of a private index dir a scan left: a failure is a warning naming it (it sits in the target's tmp, never in the tree). */
export const discardTemp = (place, dir) => removeTemp(place, dir).catch((e) => {
  console.warn(`code-review: could not remove the private index dir ${dir} on ${place.system}: ${e.message}`);
});

/**
 * First of the two calls of an uncommitted snapshot: the tracked diff against `base` (default HEAD) on a private index copy
 * and the untracked list. Resolves {dir, objects, head (the sha diffed against), tracked (diff text), others (paths)}; the private dir is left for `finishWorktree`.
 * A missing checkout is CHECKOUT_GONE; a bad TMPDIR TEMP_UNUSABLE; output over the limit DIFF_TOO_LARGE.
 */
export async function scanWorktree(place, { maxDiffBytes, base = '' }) {
  const id = randomBytes(12).toString('hex');
  if (!ID_RE.test(id)) throw new Error(`bad private dir id ${id}`);
  const cap = outputCap(maxDiffBytes);
  let r;
  try {
    r = await call(place, ['sh', '-c', SCAN, 'sh', place.path, id, String(maxDiffBytes), String(cap), base], 'sh script',
      { ok: [0, PATH_MISSING, 5, 6, 7, 9, INDEX_ODD], maxBuffer: cap, bytes: true });
  } catch (e) {
    // 3, 4 and 8 end before the dir exists or with the trap removing it; anything else (the exec failed, an unknown
    // exit) leaves the dir's fate unknown, so it is removed by id.
    if (e instanceof Refusal || ![3, 4, 8].includes(e.exitCode)) await removeById(place, id);
    else if (e.stderr?.includes(LEFT_MARK)) warnLeft(place, `cr-index-${id}`);
    throw e;
  }
  if (r.code !== 0 && r.stderr.includes(LEFT_MARK)) warnLeft(place, `cr-index-${id}`);
  if (r.code === PATH_MISSING) throw new Refusal('CHECKOUT_GONE', `${place.path} no longer exists`);
  if (r.code === INDEX_ODD) throw indexUnreadable(place.path);
  if (TEMP_TEXT[r.code]) throw new Refusal('TEMP_UNUSABLE', TEMP_TEXT[r.code](place));
  if (r.code === 9) throw new Refusal('DIFF_TOO_LARGE', 'output exceeds the size limit');
  // The script's trap is disarmed once it succeeds: from here the dir is ours, so any failure to read its output removes it.
  try {
    const [[dir, objects, head, a, b], rest] = header(r.stdout, 5);
    // The script prints `<base>/cr-index-<id>`; anything else names no dir it made.
    if (!isTempDir(dir) || dir.slice(dir.lastIndexOf('/') + 1) !== `cr-index-${id}`) {
      throw new Refusal('TEMP_UNUSABLE', `private index: the scan script printed no private index dir (${JSON.stringify(dir)})`);
    }
    const [tracked, others] = parts(rest, [a, b]);
    return {
      dir, objects, head, tracked: tracked.toString('utf8'),
      others: others.toString('utf8').split('\0').filter((p) => p && !p.endsWith('/')),
    };
  } catch (e) {
    await removeById(place, id);
    throw e;
  }
}

/**
 * Second call: restages `restage`, diffs `untracked` (in order, within the budget) and reads `prefetch` ([{side, path}]),
 * then removes the private dir; when it fails, the caller removes it (`discardTemp`). Resolves {restage: [meta], untracked: [meta], prefetch: [null | 'lazy' | content],
 * tracked (the redone diff, '' when nothing was staged), untrackedDiff}.
 */
export async function finishWorktree(place, { dir, objects, head, maxFileBytes, maxDiffBytes, restage, listed, maxUnlisted, untracked, prefetch }) {
  const cap = outputCap(maxDiffBytes);
  const items = prefetch.map(({ side, path }) => `${side === 'old' ? 'o' : 'n'}${path}`);
  const args = [dir, cQuote(objects), head, String(maxFileBytes), String(Math.floor(maxDiffBytes / 3)), String(maxDiffBytes), String(cap),
    String(restage.length), String(untracked.length), String(listed), String(maxUnlisted), ...restage, ...untracked, ...items];
  const r = await call(place, ['sh', '-c', FINISH, 'sh', place.path, ...args], 'sh script', { ok: [0, 6, 9, DIR_LEFT], maxBuffer: cap, bytes: true });
  if (r.code === DIR_LEFT) warnLeft(place, dir); // the diff succeeded: it is answered
  else if (r.code !== 0) {
    if (r.code === 6) throw new Refusal('TEMP_UNUSABLE', TEMP_TEXT[6](place));
    throw new Refusal('DIFF_TOO_LARGE', 'output exceeds the size limit');
  }
  const [lengths, rest] = header(r.stdout, 4);
  const [meta, tracked, untrackedDiff, pre] = parts(rest, lengths);
  const lines = meta.toString('utf8').split('\n').slice(0, -1);
  if (lines.length !== restage.length + untracked.length + items.length) {
    throw new Error(`sh script answered ${lines.length} meta lines for ${restage.length + untracked.length + items.length} arguments`);
  }
  let at = 0;
  const read = lines.slice(restage.length + untracked.length).map((l) => {
    if (l === '-') return null;
    if (l === 'L') return 'lazy';
    const n = Number(l);
    const content = pre.subarray(at, at + n).toString('utf8');
    at += n;
    return { content };
  });
  return {
    restage: lines.slice(0, restage.length), untracked: lines.slice(restage.length, restage.length + untracked.length),
    prefetch: read, tracked: tracked.toString('utf8'), untrackedDiff: untrackedDiff.toString('utf8'),
  };
}

/** Removes a private index dir; refuses any path not named `cr-index-*`. */
export async function removeTemp(place, dir) {
  if (!isTempDir(dir)) throw new Error(`refusing to remove ${JSON.stringify(dir)}: not a private index dir`);
  await call(place, ['rm', '-rf', '--', dir], 'rm');
}

/** True when `place.path` exists on its system (symlinks followed). */
export async function exists(place) {
  return (await call(place, ['sh', '-c', '[ -e "$1" ]', 'sh', place.path], 'exists', { ok: [0, 1], readOnly: true })).code === 0;
}

/** Full sha for a ref, or REF_UNKNOWN. */
export async function resolveCommit(place, ref) {
  checkRef(ref);
  try {
    return await out(place, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  } catch (e) {
    if (e instanceof Refusal) throw e;
    throw new Refusal('REF_UNKNOWN', `unknown ref: ${ref}`);
  }
}

/** The full ref name `name` resolves to (`refs/heads/…`, `refs/tags/…`), or null when it names no ref (an object name, or nothing). */
export async function refOf(place, name) {
  checkRef(name);
  const r = await read(place, ['rev-parse', '--symbolic-full-name', name], { ok: [0, 128] });
  const ref = r.code === 0 ? r.stdout.trim().split('\n')[0] : '';
  return ref.startsWith('refs/') ? ref : null;
}

/** HEAD's sha, or null on an unborn branch. */
export async function headOf(place) {
  const r = await read(place, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { ok: [0, 1] });
  return r.code === 0 ? r.stdout.trim() : null;
}

export const emptyTree = (place) => out(place, ['hash-object', '-t', 'tree', '--stdin']);

/** Merge base of two commits, or null when unrelated. */
export async function mergeBase(place, a, b) {
  const r = await read(place, ['merge-base', a, b], { ok: [0, 1] });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** First parent of `sha`, or null for a root commit. */
export async function parentOf(place, sha) {
  const line = await out(place, ['rev-list', '--parents', '-n1', sha]);
  return line.split(' ')[1] ?? null;
}

// A submodule may be a partial clone, where git answers a missing object by fetching it (and writing it): no transport may run.
const SUBMODULE_ENV = { GIT_ALLOW_PROTOCOL: 'none' };

// Script lines that take from the arguments a count, then per submodule read place: '1' for a git dir (else ''), its path and
// its two commits or trees. Sets `l=1` when a place no longer has both. Where a removed checkout left its empty directory, git
// answers from the parent repository, so the objects are asked for, not the path.
const SUBMODULES_LOST = `l= n=$1; shift
while [ "$n" -gt 0 ]; do
  for s in "$3" "$4"; do
    GIT_ALLOW_PROTOCOL=${SUBMODULE_ENV.GIT_ALLOW_PROTOCOL} ${GIT} -C "$2" \${1:+${GIT_DIR_ARGS.join(' ')}} cat-file -e "$s^{tree}" 2>/dev/null || l=1
  done
  shift 4; n=$((n - 1))
done`;
const submoduleArgs = (subs) => [String(subs.length), ...subs.flatMap(({ place, baseSha, headSha }) => [place.gitDir ? '1' : '', place.path, baseSha, headSha])];

// Prints "<the first sha that names no commit or tree in the object store, or nothing>\0<$l of SUBMODULES_LOST>".
const OBJECTS_EXIST = `${CD}
${SUBMODULES_LOST}
m=
for s; do ${GIT} cat-file -e "$s^{tree}" 2>/dev/null || { m=$s; break; }; done
printf '%s\\0%s' "$m" "$l"`;

/**
 * One call: {missing, lost}, the first of `shas` missing from the object store (null when all are present) and whether one of
 * `submodules` (a snapshot's `subs`) can no longer be read where it was.
 */
export async function checkObjects(place, shas, submodules = []) {
  const [missing, lost] = (await readSh(place, OBJECTS_EXIST, [...submoduleArgs(submodules), ...new Set(shas)])).stdout.split('\0');
  return { missing: missing || null, lost: lost === '1' };
}

/** The first of `shas` missing from the object store, or null when all are present. One call. */
export const objectsExist = async (place, shas) => (await checkObjects(place, shas)).missing;

/** File content at `sha:path`, or null when absent. */
export async function show(place, sha, path) {
  const r = await read(place, ['show', `${sha}:${path}`], { ok: [0, 128] });
  return r.code === 0 ? r.stdout : null;
}

const STATUS_ARGS = ['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--untracked-files=normal'];

/** {head, branch, dirty} from `git status --porcelain=v2 -z --branch` output: head null on an unborn branch, branch 'HEAD' when detached. */
function parseStatus(text) {
  let head = null;
  let branch = 'HEAD';
  let dirty = false;
  for (const rec of text.split('\0')) {
    if (rec.startsWith('# branch.oid ')) { const v = rec.slice(13); head = v === '(initial)' ? null : v; }
    else if (rec.startsWith('# branch.head ')) { const v = rec.slice(14); branch = v === '(detached)' ? 'HEAD' : v; }
    else if (rec && !rec.startsWith('# ')) dirty = true;
  }
  return { head, branch, dirty };
}

/** {head, branch, dirty} from one `git status` (null when the checkout is gone). */
export const statusOf = async (place) => (await probe(place, { path: place.path, status: true })).status;

/** The refusals of a status probe that a read degrades on. */
export const PROBE_UNREADABLE = ['INDEX_UNREADABLE', ...UNREACHABLE];

// Read-only. $1 the checkout, $2 the main checkout (either may be ''), $3 '1' for status, $4 a commit to test for being an
// ancestor of HEAD (or ''), then SUBMODULES_LOST's arguments, then shas. Enters the first that exists (exit PATH_MISSING: neither), prints
// "<checkout|main>\0<first sha missing from the object store, or nothing>\0<ancestry>\0<$l>\0", where ancestry is `1` ($4 is
// HEAD or an ancestor of it), `0` (it is not, or git cannot tell: a commit missing from the store) or nothing (not asked,
// or not in the checkout), then, when asked and in the checkout, the status records.
const PROBE = `if [ -n "$1" ] && [ -e "$1" ]; then w=checkout; cd -- "$1" || exit 3
elif [ -n "$2" ] && [ -e "$2" ]; then w=main; cd -- "$2" || exit 3
else exit ${PATH_MISSING}; fi
st=$3; anc=$4; shift 4
${SUBMODULES_LOST}
m=
for s; do ${GIT} cat-file -e "$s^{tree}" 2>/dev/null || { m=$s; break; }; done
a=
if [ -n "$anc" ] && [ "$w" = checkout ]; then
  if ${GIT} merge-base --is-ancestor "$anc" HEAD 2>/dev/null; then a=1; else a=0; fi
fi
printf '%s\\0%s\\0%s\\0%s\\0' "$w" "$m" "$a" "$l"
[ "$st" = 1 ] && [ "$w" = checkout ] || exit 0
${GIT} ${STATUS_ARGS.join(' ')} || ${INDEX_OR_FAIL}`;

/**
 * One call on `place`'s system: where a checkout is (`path`, else `mainPath`; '' = none), the first of `shas` missing
 * from that repo's object store, (`status`, in the checkout only) its {head, branch, dirty}, and (`ancestorOf`, in the
 * checkout only) whether that commit is no longer HEAD or an ancestor of it: history was rewritten under it.
 * Resolves {where: 'checkout'|'main'|null, missing: sha|null, status: {head, branch, dirty}|null, rewritten: true|false|null},
 * and with `submodules` (a snapshot's `subs`) `lost`: one of them can no longer be read where it was.
 */
export async function probe(place, { path, mainPath = '', status = false, shas = [], ancestorOf = '', submodules = [] }) {
  const r = await call(place, ['sh', '-c', PROBE, 'sh', path ?? '', mainPath ?? '', status ? '1' : '0', ancestorOf ?? '', ...submoduleArgs(submodules), ...new Set(shas)], 'sh script', { ok: [0, PATH_MISSING, INDEX_ODD], readOnly: true });
  if (r.code === PATH_MISSING) return { where: null, missing: null, status: null, rewritten: null };
  if (r.code === INDEX_ODD) throw indexUnreadable(path);
  const [where, missing, anc, lost] = r.stdout.split('\0', 4);
  const rest = r.stdout.slice(where.length + missing.length + anc.length + lost.length + 4);
  return {
    where, missing: missing || null, status: status && where === 'checkout' ? parseStatus(rest) : null,
    rewritten: anc === '1' ? false : anc === '0' ? true : null,
    ...(submodules.length ? { lost: lost === '1' } : {}),
  };
}

/** Whether commit `a` is `b` or an ancestor of it; false also when either is missing from the object store. */
export async function isAncestor(place, a, b) {
  return (await read(place, ['merge-base', '--is-ancestor', a, b], { ok: [0, 1, 128] })).code === 0;
}

// After `cd -- "$1"; shift`: $1 one commit, $2..$3 a range, $4 its commit cap. The stable patch id of $1, then of each
// commit of the range (at most $4), as `<patch id> <commit>` lines. A merge is diffed against its first parent; a commit
// with no diff prints no line, nor does $1 when it is missing from the store. The range's ends must resolve (exit 8 otherwise).
const PATCH_IDS = `${CD}
s=$1 f=$2 t=$3 n=$4
LOG='log -p -m --first-parent --no-color --no-ext-diff --no-textconv --submodule=short --ignore-submodules=none --format=commit%x20%H'
{ ${GIT} cat-file -e "$f^{commit}" && ${GIT} cat-file -e "$t^{commit}"; } 2>/dev/null || exit 8
${GIT} $LOG --no-walk "$s" 2>/dev/null | ${GIT} patch-id --stable || exit 8
${GIT} $LOG --max-count="$n" "$f..$t" | ${GIT} patch-id --stable || exit 8`;

/**
 * Stable patch ids (`git patch-id --stable`) of commit `sha` and of the commits of `from..to` (at most `max`), in one
 * read-only call: Map commit -> patch id. A commit with no patch (empty, a merge with no first-parent change, or missing) is absent.
 */
export async function patchIds(place, sha, from, to, max) {
  // Object names only: the script passes them to git as revisions, where a leading `-` would be read as an option.
  for (const x of [sha, from, to]) if (typeof x !== 'string' || !OID_RE.test(x)) throw new Refusal('BAD_REF', `not an object name: ${JSON.stringify(x)}`);
  if (!Number.isInteger(max) || max < 1) throw new Refusal('INVALID_ARGUMENT', `max must be a positive integer, got ${JSON.stringify(max)}`);
  const r = await readSh(place, PATCH_IDS, [sha, from, to, String(max)]);
  const ids = new Map();
  for (const line of r.stdout.split('\n')) {
    const [id, commit] = line.trim().split(' ');
    if (id && commit) ids.set(commit, id);
  }
  return ids;
}

/** Raw unified diff between two trees/commits. */
export const diffBetween = (place, from, to, opts) => read(place, [...DIFF_FLAGS, from, to], opts).then((r) => r.stdout);

// Read-only. $1 the checkout, $2 and $3 the commits whose .gitmodules name the submodules, then per submodule: its path, its
// path before a rename (else the same), its old and its new commit ('' = none on that side). Looks for a repository that has
// both commits: the submodule's checkout, this worktree's `modules/`, then the main checkout's (what is left of a deleted worktree).
// Prints per submodule "<w a checkout | g a git dir | m found, but a commit is missing | u none found>\0<its dir>\0<its empty tree>\0".
// The reviewed content names submodules and may hold symlinks, so it could point a read at another repository: a checkout
// must resolve to its own path, and a name must have no `..` component (git refuses such a name too).
const FIND_SUBMODULES = `${CD}
r=$(pwd -P) || exit 3
own=$(${GIT} rev-parse --git-path modules) && common=$(${GIT} rev-parse --git-common-dir) || exit 4
case $own in /*) ;; *) own=$r/$own ;; esac
case $common in /*) ;; *) common=$r/$common ;; esac
names=
for c in "$1" "$2"; do names="$names
$(${GIT} config --blob "$c:.gitmodules" --get-regexp '^submodule\\..*\\.path$' 2>/dev/null)"; done
shift 2
unset GIT_DIR GIT_WORK_TREE
set -f
IFS='
'
# --work-tree: as for a \`gitDir\` place, the store's core.worktree may be gone.
has() { found=1; for s in "$old" "$new"; do [ -z "$s" ] || ${GIT} --git-dir="$1" --work-tree=. cat-file -e "$s^{commit}" 2>/dev/null || return 1; done; }
find() {
  d=$r/$path
  # Without its own .git, git run there would answer for the parent repository.
  if [ -e "$d/.git" ] && [ "$(cd -- "$d" 2>/dev/null && pwd -P)" = "$d" ] && g=$(${GIT} -C "$d" rev-parse --absolute-git-dir 2>/dev/null) && has "$g"; then how=w at=$d; return; fi
  for l in $names "submodule.$path.path $path"; do
    n=
    for p in "$path" "$was"; do case $l in "submodule."*".path $p") n=\${l#submodule.}; n=\${n%".path $p"} ;; esac; done
    case /$n/ in //|*/../*) continue ;; esac
    for g in "$own/$n" "$common/modules/$n"; do
      if [ -d "$g/objects" ] && has "$g"; then how=g at=$g; return; fi
    done
  done
  how=\${found:+m} at=
}
while [ "$#" -gt 0 ]; do path=$1 was=$2 old=$3 new=$4; shift 4
  found= how= at= e=
  find
  [ -z "$at" ] || e=$(${GIT} --git-dir="$g" --work-tree=. hash-object -t tree --stdin </dev/null) || exit 4
  printf '%s\\0%s\\0%s\\0' "\${how:-u}" "$at" "$e"
done`;

/**
 * The local repository of each submodule in `links` ([{path, oldPath, from, to}], commits null on a side without it), as the
 * .gitmodules of `commits` ([from, to]) name them, in one read-only call. Per link: {place, emptyTree}, or
 * {missing: 'repository' | 'commit'}. The places never fetch.
 */
export async function findSubmodules(place, commits, links) {
  const args = links.flatMap(({ path, oldPath, from, to }) => [path, oldPath ?? path, from ?? '', to ?? '']);
  const out = (await readSh(place, FIND_SUBMODULES, [...commits, ...args], { env: SUBMODULE_ENV })).stdout.split('\0');
  if (out.length !== links.length * 3 + 1) throw new Error(`submodules: ${out.length - 1} fields for ${links.length} submodules`);
  return links.map((_, i) => {
    const [how, path, emptyTree] = out.slice(i * 3, i * 3 + 3);
    if (!path) return { missing: how === 'm' ? 'commit' : 'repository' };
    return { place: { system: place.system, remoteId: place.remoteId, path, gitDir: how === 'g', env: SUBMODULE_ENV }, emptyTree };
  });
}

// One line per argument: its lstat size (`ls -ldn` reports a symlink itself), or `-` when it does not exist.
// Names are never echoed, so a newline in one cannot shift the lines.
const SIZES = `${CD}
for f; do s=$(ls -ldn -- "./$f" 2>/dev/null) && printf '%s\\n' "$s" | awk 'NR==1{print $5}' || echo -; done`;

/** lstat size of each relative path (null = absent; a device = 0), in argument order. */
export async function sizes(place, rels) {
  const res = [];
  for (let i = 0; i < rels.length; i += SIZE_CHUNK) {
    const chunk = rels.slice(i, i + SIZE_CHUNK);
    const got = (await readSh(place, SIZES, chunk)).stdout.split('\n').slice(0, -1);
    if (got.length !== chunk.length) throw new Error(`sizes: ${got.length} answers for ${chunk.length} paths`);
    res.push(...got.map((s) => (s === '-' ? null : Number(s) || 0)));
  }
  return res;
}

// Each argument's diff as an addition, concatenated (`--no-index` exits 1 when files differ).
const DIFF_UNTRACKED = `${CD}
for f; do ${GIT} ${DIFF_FLAGS.map(shq).join(' ')} --no-index -- /dev/null "$f"; s=$?; [ "$s" -le 1 ] || exit "$s"; done`;

/**
 * Diffs of untracked files as additions, in order. `files` is [{rel, size}]; one call per chunk of at most
 * UNTRACKED_CHUNK paths and a third of `opts.maxBuffer` in summed size, so a chunk stays under the per-call fence.
 */
export async function diffUntrackedBatch(place, files, opts = {}) {
  const budget = (opts.maxBuffer ?? MAX_DIFF_BYTES) / 3;
  let text = '';
  let chunk = [];
  let sum = 0;
  const flush = async () => {
    if (chunk.length) text += (await readSh(place, DIFF_UNTRACKED, chunk, opts)).stdout;
    chunk = [];
    sum = 0;
  };
  for (const { rel, size } of files) {
    if (chunk.length && (chunk.length >= UNTRACKED_CHUNK || sum + size > budget)) await flush();
    chunk.push(rel);
    sum += size;
  }
  await flush();
  return text;
}

// Prints a working-tree file that resolves inside the checkout and is a regular file; exit 3 otherwise.
// The trailing `.` keeps a name ending in a newline intact through command substitution.
const READ_FILE = `${CD}
r=$(pwd -P) || exit 3
f=$(realpath "./$1" 2>/dev/null && echo .); s=$?; [ "$s" -eq 0 ] || exit "$s"
f=\${f%.}; f=\${f%?}
case $f in "$r"/*) ;; *) exit 3 ;; esac
[ -f "$f" ] || exit 3
exec cat -- "$f"`;

/** Working-tree content of `rel`, or null when absent, unreadable or outside the checkout. Over MAX_DIFF_BYTES: DIFF_TOO_LARGE. */
export async function readWorktreeFile(place, rel) {
  try {
    return (await readSh(place, READ_FILE, [rel])).stdout;
  } catch (e) {
    if (e instanceof Refusal || e.exitCode === 126 || e.exitCode === 127) throw e; // a missing tool fails loudly
    return null;
  }
}

// Line count of each path at $2 (a commit), as `diff --numstat` from the empty tree: `<lines>\t<'-' when binary>\t<path>\0`.
const OLD_LINE_COUNTS = `${CD}
e=$(${GIT} hash-object -t tree --stdin </dev/null) || exit 4
b=$1; shift
exec ${GIT} diff --numstat -z --no-renames --no-color --no-ext-diff --no-textconv --no-relative --ignore-submodules=none "$e" "$b" -- "$@"`;

/** Line counts of `paths` at commit `sha`: Map path -> count (null when git counts it binary); absent paths are left out. */
export async function lineCountsAt(place, sha, paths) {
  const counts = new Map();
  for (let i = 0; i < paths.length;) {
    const chunk = [];
    for (let bytes = 0; i < paths.length && (!chunk.length || bytes + Buffer.byteLength(paths[i]) <= ARGV_BUDGET); i++) {
      bytes += Buffer.byteLength(paths[i]) + 1;
      chunk.push(paths[i]);
    }
    const r = await readSh(place, OLD_LINE_COUNTS, [sha, ...chunk], { env: { GIT_LITERAL_PATHSPECS: '1' } });
    for (const rec of r.stdout.split('\0')) {
      const m = rec.match(/^(-|\d+)\t(?:-|\d+)\t([\s\S]*)$/);
      if (m) counts.set(m[2], m[1] === '-' ? null : Number(m[1]));
    }
  }
  return counts;
}

/** Rename map for `from..to`: {newPath: oldPath}. */
export async function renames(place, from, to) {
  const r = await read(place, ['diff', '-M', '--name-status', '-z', from, to]);
  const parts = r.stdout.split('\0');
  const map = {};
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i];
    if (s.startsWith('R')) { map[parts[i + 2]] = parts[i + 1]; i += 2; } else i += 1;
  }
  return map;
}

// One commit record per `\x1e`, its fields split by `\x1f`; read by parseLog.
const LOG_FORMAT = '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%P%x1f%s%x1e';
const parseLog = (stdout) => stdout.split('\x1e').map((s) => s.trim()).filter(Boolean).map((rec) => {
  const [sha, short, author, date, parents, subject] = rec.split('\x1f');
  return { sha, short, author, date, subject, merge: parents.split(' ').filter(Boolean).length > 1 };
});

/** Commits, newest first. `range` is `a..b`; otherwise the last `limit` commits from HEAD. */
export async function commitLog(place, { range, limit = 50 } = {}) {
  const args = range ? ['log', LOG_FORMAT, range] : ['log', LOG_FORMAT, '-n', String(limit), 'HEAD'];
  const r = await read(place, args, { ok: [0, 128] });
  return parseLog(r.stdout);
}

/** The record of one commit (a full sha, already resolved), shaped as a `commitLog` row. */
export async function commitOf(place, sha) {
  return parseLog((await read(place, ['log', LOG_FORMAT, '-n', '1', sha])).stdout)[0];
}

/** Current branch name, or 'HEAD' when detached. Works on an unborn branch. */
export async function currentBranch(place) {
  const r = await read(place, ['symbolic-ref', '-q', '--short', 'HEAD'], { ok: [0, 1] });
  return r.code === 0 ? r.stdout.trim() : 'HEAD';
}
