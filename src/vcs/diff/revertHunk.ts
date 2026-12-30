// Reverting one hunk of the working tree from /diff. Only the working-tree
// source can do it: its hunks are `git diff HEAD` (gitDiff.ts), so the hunk
// is a well-defined patch against the file on disk and `git apply -R` takes
// it back. A turn's hunks are edit-time patches with no anchor to the file as
// it is now, so /diff points those at the working tree instead.
//
// The hunk is re-read from a fresh `git diff HEAD -- <path>` before anything
// is written: /diff's parsed hunks drop the `\ No newline at end of file`
// markers git needs, and a hunk that is no longer in the diff means the file
// moved since the view was taken. The revert touches the working tree only. A
// file with staged changes is refused, because the index would still hold
// what the working tree lost, and the next commit would bring it back, and so
// is one in conflict, which would lose one side of the merge. So are the
// shapes a single hunk cannot carry: new, deleted, renamed and binary files,
// submodules, and diffs cut short.
import type { StructuredPatchHunk } from 'diff'
import { findCanonicalGitRoot, findGitRoot, gitExe, parsePorcelainZ } from 'src/vcs/git/git.js'
import { PATCH_FORMAT } from 'src/vcs/git/gitDiff.js'
import { execFileNoThrowWithCwd } from 'src/shared/proc/execFileNoThrow.js'
import type { DiffFile } from 'src/vcs/diff/hooks/useDiffData.js'

export type RevertableFile = Pick<
  DiffFile,
  'path' | 'isBinary' | 'isLargeFile' | 'isTruncated' | 'isNewFile' | 'isUntracked' | 'renamedFrom'
>

export type RevertResult = { ok: true } | { ok: false; reason: string }

/** What `x` in /diff does: ask to revert a hunk, or say why it can't. */
export type RevertIntent =
  | { kind: 'confirm'; hunk: StructuredPatchHunk; question: string }
  | { kind: 'notice'; text: string }

/** Runs git in `cwd`, feeding `input` on stdin; the seam tests drive. */
export type RunGit = (
  args: string[],
  cwd: string,
  input?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>

const GIT_TIMEOUT_MS = 10_000
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const HUNK_LINE_RE = /^[ +\-\\]/
const SUBMODULE_LINE_RE = /^[+-]Subproject commit [0-9a-f]{40}/
const CONFLICT_LETTERS_RE = /U|AA|DD/
const GIT_ERROR_PREFIX_RE = /^error:\s*/

const runGit: RunGit = (args, cwd, input) =>
  execFileNoThrowWithCwd(gitExe(), args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    ...(input !== undefined && { input }),
  })

/** Why this hunk cannot be reverted on its own, or `null` when it can. */
export function revertBlocker(
  file: RevertableFile,
  hunk: StructuredPatchHunk,
): string | null {
  if (file.isBinary) return 'binary files cannot be reverted hunk by hunk'
  if (file.isUntracked || file.isNewFile || (hunk.oldStart === 0 && hunk.oldLines === 0)) {
    return 'a new file has no earlier version to go back to'
  }
  if (hunk.newStart === 0 && hunk.newLines === 0) {
    return 'a deleted file cannot be restored hunk by hunk'
  }
  if (file.renamedFrom) return 'renamed files cannot be reverted hunk by hunk'
  if (hunk.lines.some(line => SUBMODULE_LINE_RE.test(line))) {
    return 'a submodule cannot be reverted hunk by hunk'
  }
  // What a byte that is not UTF-8 was read as, and the patch would write.
  if (hunk.lines.some(line => line.includes('\ufffd'))) {
    return 'its text is not all UTF-8, so it could not be written back as it was'
  }
  if (file.isLargeFile || file.isTruncated) {
    return "this file's diff is truncated, so the hunk may be incomplete"
  }
  return null
}

/**
 * The canonical roots in `paths` that stand in for a worktree: a path inside a
 * worktree resolves to its main checkout (resolveWorkspaceRoots), so /diff
 * shows — and must not write to — that checkout on its behalf.
 */
export function worktreeShadowedRoots(paths: string[]): Set<string> {
  const shadowed = new Set<string>()
  for (const path of paths) {
    const own = findGitRoot(path)
    const canonical = findCanonicalGitRoot(path)
    if (own && canonical && own !== canonical) shadowed.add(canonical)
  }
  return shadowed
}

const ON_A_HUNK = 'move the cursor onto a changed hunk to revert it'

/**
 * The decision behind `x`: `source` is the active /diff source, `hunks` the
 * selected file's real hunks, `atCursor` the hunk segment under the cursor
 * (rowLines.hunkAtRow) — a context hunk a gap reveal synthesized is not one
 * of `hunks`, and is not revertable. `shadowedRoot`: the file's repo is the
 * main checkout a worktree session's view resolved to (worktreeShadowedRoots),
 * whose hunks are not this session's to revert.
 */
export function planHunkRevert(
  source: 'working' | 'turn' | 'stash',
  file: RevertableFile | null,
  hunks: readonly StructuredPatchHunk[],
  atCursor: StructuredPatchHunk | null,
  options: { shadowedRoot?: boolean } = {},
): RevertIntent {
  if (source !== 'working') {
    return { kind: 'notice', text: 'switch the source to the working tree to revert a hunk' }
  }
  if (options.shadowedRoot) {
    return { kind: 'notice', text: "can't revert: /diff shows the main checkout here, not this worktree" }
  }
  if (!file || !atCursor) return { kind: 'notice', text: ON_A_HUNK }
  const blocker = revertBlocker(file, atCursor)
  if (blocker) return { kind: 'notice', text: `can't revert: ${blocker}` }
  if (!hunks.includes(atCursor)) return { kind: 'notice', text: ON_A_HUNK }
  const added = atCursor.lines.filter(l => l.startsWith('+')).length
  const removed = atCursor.lines.filter(l => l.startsWith('-')).length
  return {
    kind: 'confirm',
    hunk: atCursor,
    question: `Revert the hunk at line ${firstChangedLine(atCursor)} (+${added} -${removed})?`,
  }
}

/** The new-file line of the hunk's first change: its leading context skipped. */
function firstChangedLine(hunk: StructuredPatchHunk): number {
  let line = hunk.newStart
  for (const raw of hunk.lines) {
    if (raw.startsWith('+') || raw.startsWith('-')) break
    line += 1
  }
  return line
}

/** One file's hunks as git prints them, `\ No newline at end of file` markers kept. */
export function parseRawHunks(diff: string): StructuredPatchHunk[] {
  const hunks: StructuredPatchHunk[] = []
  let current: StructuredPatchHunk | null = null
  for (const line of diff.split('\n')) {
    const header = HUNK_HEADER_RE.exec(line)
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      }
      hunks.push(current)
    } else if (current && HUNK_LINE_RE.test(line)) {
      current.lines.push(line)
    }
  }
  return hunks
}

/** The lines that say what a hunk changes: no markers, no blank split artifacts. */
const changeLines = (hunk: StructuredPatchHunk): string[] =>
  hunk.lines.filter(line => line !== '' && !line.startsWith('\\'))

function sameHunk(a: StructuredPatchHunk, b: StructuredPatchHunk): boolean {
  if (
    a.oldStart !== b.oldStart ||
    a.oldLines !== b.oldLines ||
    a.newStart !== b.newStart ||
    a.newLines !== b.newLines
  ) {
    return false
  }
  const x = changeLines(a)
  const y = changeLines(b)
  return x.length === y.length && x.every((line, i) => line === y[i])
}

/** `path` as a patch names it: quoted, or a tab in it would end the name there. */
function quoteName(path: string): string {
  const escaped = path.replace(/[\x00-\x1f\x7f"\\]/g, char => `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`)
  return `"${escaped}"`
}

/** `hunk` of `path` as a unified diff `git apply` reads (a/ b/ prefixes, -p1). */
export function singleHunkPatch(path: string, hunk: StructuredPatchHunk): string {
  return [
    `--- ${quoteName(`a/${path}`)}`,
    `+++ ${quoteName(`b/${path}`)}`,
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines,
    '',
  ].join('\n')
}

/** First line of git's complaint, for the status line. */
function firstLine(stderr: string): string {
  return stderr.trim().split('\n')[0]?.replace(GIT_ERROR_PREFIX_RE, '') ?? ''
}

const MOVED = 'the file changed since the diff was taken'

/** Why the index keeps `path` from being reverted in the working tree, or `null` when it does not. */
export async function indexBlocker(
  repoRoot: string,
  path: string,
  run: RunGit = runGit,
): Promise<string | null> {
  const status = await run(
    ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=no', '--', path],
    repoRoot,
  )
  if (status.code !== 0) return firstLine(status.stderr) || 'git status failed'
  // By name: git also takes a path like `a[1].ts` for a pattern, matching a1.ts.
  const letters = parsePorcelainZ(status.stdout).find(file => file.path === path)?.letters
  // The first letter is the index against HEAD, a blank when they agree.
  if (letters === undefined || letters[0] === ' ') return null
  return CONFLICT_LETTERS_RE.test(letters)
    ? `${path} is in conflict — resolve it first`
    : `${path} has staged changes — unstage it first`
}

/**
 * Takes `hunk` back out of `file` in the working tree of `repoRoot`. The hunk
 * must still be in the file's diff, and `git apply -R --check` must accept it,
 * before anything is written; otherwise the file is left as it is and the
 * reason comes back.
 */
export async function revertHunk(
  repoRoot: string,
  file: RevertableFile,
  hunk: StructuredPatchHunk,
  run: RunGit = runGit,
): Promise<RevertResult> {
  const blocker = revertBlocker(file, hunk)
  if (blocker) return { ok: false, reason: blocker }

  const held = await indexBlocker(repoRoot, file.path, run)
  if (held) return { ok: false, reason: held }

  const diff = await run(['diff', ...PATCH_FORMAT, 'HEAD', '--', file.path], repoRoot)
  const fresh = diff.code === 0 ? parseRawHunks(diff.stdout).find(h => sameHunk(h, hunk)) : undefined
  if (!fresh) return { ok: false, reason: MOVED }

  const patch = singleHunkPatch(file.path, fresh)
  // `nowarn` keeps the user's `apply.whitespace` from tidying what comes back.
  const apply = ['apply', '-R', '--recount', '--whitespace=nowarn']
  const check = await run([...apply, '--check', '-'], repoRoot, patch)
  if (check.code !== 0) {
    const why = firstLine(check.stderr)
    return { ok: false, reason: why ? `${MOVED} (${why})` : MOVED }
  }
  const applied = await run([...apply, '-'], repoRoot, patch)
  if (applied.code !== 0) {
    return { ok: false, reason: firstLine(applied.stderr) || 'git apply failed' }
  }
  return { ok: true }
}
