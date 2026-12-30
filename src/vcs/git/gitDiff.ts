import type { StructuredPatchHunk } from 'diff'
import { getCwd } from 'src/shared/fs/cwd.js'
import { execFileNoThrowWithCwd } from 'src/shared/proc/execFileNoThrow.js'
import {
  findGitRoot,
  getDefaultBranch,
  getHead,
  getIsGit,
  gitExe,
} from 'src/vcs/git/git.js'
import { getKnownParentBranch } from 'src/vcs/git/ghPrStatus.js'

export type GitDiffStats = {
  filesCount: number
  linesAdded: number
  linesRemoved: number
}

export type PerFileStats = {
  added: number
  removed: number
  isBinary: boolean
  isUntracked?: boolean
  /** Original path when git detected a rename (numstat `old => new`). */
  renamedFrom?: string
}

export type GitDiffResult = {
  stats: GitDiffStats
  perFileStats: Map<string, PerFileStats>
  hunks: Map<string, StructuredPatchHunk[]>
}

const GIT_TIMEOUT_MS = 5000
/** Changed files listed one by one; past it only their number is known. */
const MAX_FILES = 500
const MAX_DIFF_SIZE_BYTES = 1_000_000 // 1 MB - skip files larger than this
/** Lines kept of one file's diff: 10,000 take about 0.1 s to draw. */
const MAX_LINES_PER_FILE = 10_000
/**
 * Room for the diff of every file together. A command that outgrows its buffer
 * fails as a whole, so one generated file would hide all the small ones.
 */
const MAX_GIT_OUTPUT_BYTES = 20_000_000
/** The tree with nothing in it, which git knows by this name in any repo. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

const RENAME_BRACE_RE = /\{(.*?) => (.*?)\}/
const RENAME_ARROW = ' => '

/**
 * Run a git command against an explicit repo root when `cwd` is provided
 * (multi-repo workspace diffing), or the ambient cwd otherwise. Always
 * resolves; callers fail-open on a non-zero `code`.
 */
export function runGit(
  args: string[],
  cwd?: string,
  timeout: number = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; code: number }> {
  // Paths as they are: by default git escapes any accent in them.
  return execFileNoThrowWithCwd(gitExe(), ['-c', 'core.quotePath=false', ...args], {
    cwd,
    timeout,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    preserveOutputOnError: false,
  })
}

/**
 * `git diff` of the working tree against HEAD, or against nothing at all in a
 * repo that has no commit yet.
 */
async function diffWorkingTree(
  args: string[],
  cwd?: string,
): Promise<{ stdout: string; code: number }> {
  const diffFrom = (base: string) =>
    runGit(['--no-optional-locks', 'diff', base, ...args], cwd)
  const result = await diffFrom('HEAD')
  if (result.code === 0) return result
  const head = await runGit(
    ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD'],
    cwd,
  )
  // Exit 1 is how rev-parse says there is no such commit.
  return head.code === 1 ? diffFrom(EMPTY_TREE) : result
}

/**
 * Resolve a numstat path that may encode a rename. Git emits two forms:
 *   "old/path => new/path"            (no common prefix/suffix)
 *   "src/{old => new}/file.ts"        (brace form with common segments)
 * Returns the new path plus the original (renamedFrom) when a rename is
 * detected, else just the path unchanged.
 */
function parseRenamePath(raw: string): { path: string; renamedFrom?: string } {
  if (!raw.includes(RENAME_ARROW)) return { path: raw }
  const brace = raw.match(RENAME_BRACE_RE)
  if (brace) {
    const oldPart = brace[1] ?? ''
    const newPart = brace[2] ?? ''
    const collapse = (part: string) =>
      raw.replace(RENAME_BRACE_RE, part).replace(/\/\//g, '/')
    return { path: collapse(newPart), renamedFrom: collapse(oldPart) }
  }
  const [oldPath, newPath] = raw.split(RENAME_ARROW)
  return { path: (newPath ?? raw).trim(), renamedFrom: (oldPath ?? '').trim() }
}

/**
 * Fetch git diff stats comparing the working tree to HEAD. `stats.filesCount`
 * counts every changed file; `perFileStats` holds them all, up to MAX_FILES.
 * Returns null when git could not say what changed: not a repo, a failed
 * command, a timeout.
 */
export async function fetchGitDiff(
  cwd?: string,
): Promise<GitDiffResult | null> {
  // For the ambient repo, gate on the memoized getIsGit. When an explicit
  // repo root is passed (workspace diffing), trust the caller's resolved
  // root and let the git command fail-open instead.
  if (!cwd && !(await getIsGit())) return null

  // `git diff` never sees an untracked file, so they are listed on their own.
  const untracked = await listUntrackedFiles(cwd)

  // Quick probe: use --shortstat to get totals without loading all content.
  // This is O(1) memory and lets us detect massive diffs (e.g., jj workspaces)
  // before committing to expensive operations.
  const { stdout: shortstatOut, code: shortstatCode } = await diffWorkingTree(
    ['--shortstat'],
    cwd,
  )

  if (shortstatCode === 0) {
    const quickStats = parseShortstat(shortstatOut)
    if (quickStats && quickStats.filesCount > MAX_FILES) {
      // Too many files - return accurate totals but skip per-file details
      // to avoid loading hundreds of MB into memory
      quickStats.filesCount += untracked?.length ?? 0
      return {
        stats: quickStats,
        perFileStats: new Map(),
        hunks: new Map(),
      }
    }
  }

  // Get stats via --numstat (all uncommitted changes vs HEAD)
  const { stdout: numstatOut, code: numstatCode } = await diffWorkingTree(
    ['--numstat'],
    cwd,
  )

  if (numstatCode !== 0) return null

  const { stats, perFileStats } = parseGitNumstat(numstatOut)

  // Nothing to list, and git could not say whether there are new files.
  if (untracked === null && perFileStats.size === 0) return null

  // Include untracked files (new files not yet staged) in the slots left.
  // Just filenames - no content reading for performance
  const newFiles = untracked ?? []
  stats.filesCount += newFiles.length
  for (const path of newFiles.slice(0, MAX_FILES - perFileStats.size)) {
    perFileStats.set(path, {
      added: 0,
      removed: 0,
      isBinary: false,
      isUntracked: true,
    })
  }

  // Return stats only - hunks are fetched on-demand via fetchGitDiffHunks()
  // to avoid expensive git diff HEAD call on every poll
  return { stats, perFileStats, hunks: new Map() }
}

/**
 * Fetch git diff hunks on-demand (for DiffDialog).
 * Separated from fetchGitDiff() to avoid expensive calls during polling.
 */
export async function fetchGitDiffHunks(
  cwd?: string,
): Promise<Map<string, StructuredPatchHunk[]>> {
  if (!cwd && !(await getIsGit())) return new Map()

  // Force standard a/ b/ prefixes so parseGitDiff matches regardless of the
  // user's diff.mnemonicPrefix / diff.noprefix git config.
  const { stdout: diffOut, code: diffCode } = await diffWorkingTree(
    ['--src-prefix=a/', '--dst-prefix=b/'],
    cwd,
  )

  if (diffCode !== 0) {
    return new Map()
  }

  return parseGitDiff(diffOut)
}

export type NumstatResult = {
  stats: GitDiffStats
  perFileStats: Map<string, PerFileStats>
}

/**
 * Parse git diff --numstat output into stats.
 * Format: <added>\t<removed>\t<filename>
 * Binary files show '-' for counts.
 */
export function parseGitNumstat(stdout: string): NumstatResult {
  const lines = stdout.trim().split('\n').filter(Boolean)
  let added = 0
  let removed = 0
  let validFileCount = 0
  const perFileStats = new Map<string, PerFileStats>()

  for (const line of lines) {
    const parts = line.split('\t')
    // Valid numstat lines have exactly 3 tab-separated parts: added, removed, filename
    if (parts.length < 3) continue

    validFileCount++
    const addStr = parts[0]
    const remStr = parts[1]
    const rawPath = parts.slice(2).join('\t') // filename may contain tabs
    // Resolve rename forms ("old => new", "src/{old => new}/f") to the new
    // path so this key matches parseGitDiff's hunk key (which uses b/<new>).
    const { path: filePath, renamedFrom } = parseRenamePath(rawPath)
    const isBinary = addStr === '-' || remStr === '-'
    const fileAdded = isBinary ? 0 : parseInt(addStr ?? '0', 10) || 0
    const fileRemoved = isBinary ? 0 : parseInt(remStr ?? '0', 10) || 0

    added += fileAdded
    removed += fileRemoved

    perFileStats.set(filePath, {
      added: fileAdded,
      removed: fileRemoved,
      isBinary,
      ...(renamedFrom ? { renamedFrom } : {}),
    })
  }

  return {
    stats: {
      filesCount: validFileCount,
      linesAdded: added,
      linesRemoved: removed,
    },
    perFileStats,
  }
}

/**
 * Parse unified diff output into per-file hunks.
 * Splits by "diff --git" and parses each file's hunks.
 *
 * Applies limits:
 * - Files >1MB: skipped entirely (not in result map)
 * - Files ≤1MB: parsed but limited to MAX_LINES_PER_FILE lines. The hunk
 *   headers keep git's own counts, which is how isCutAtLineCap can tell.
 */
export function parseGitDiff(
  stdout: string,
): Map<string, StructuredPatchHunk[]> {
  const result = new Map<string, StructuredPatchHunk[]>()
  if (!stdout.trim()) return result

  // Split by file diffs
  const fileDiffs = stdout.split(/^diff --git /m).filter(Boolean)

  for (const fileDiff of fileDiffs) {
    // Skip files larger than 1MB. Measure actual UTF-8 bytes, not
    // string.length (UTF-16 code units) — a multibyte (e.g. CJK) diff of
    // several real MB has a much smaller .length and would slip past the cap.
    if (Buffer.byteLength(fileDiff, 'utf8') > MAX_DIFF_SIZE_BYTES) {
      continue
    }

    const lines = fileDiff.split('\n')

    // Extract filename from first line: "a/path/to/file b/path/to/file".
    // The single-char prefix is matched loosely (`.`) so mnemonic prefixes
    // (c/w, i/w, o/w) still parse if a caller didn't force a/ b/.
    const headerMatch = lines[0]?.match(/^.\/(.+?) .\/(.+)$/)
    if (!headerMatch) continue
    const filePath = headerMatch[2] ?? headerMatch[1] ?? ''

    // Find and parse hunks
    const fileHunks: StructuredPatchHunk[] = []
    let currentHunk: StructuredPatchHunk | null = null
    let lineCount = 0

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i] ?? ''

      // StructuredPatchHunk header: @@ -oldStart,oldLines +newStart,newLines @@
      const hunkMatch = line.match(
        /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/,
      )
      if (hunkMatch) {
        if (currentHunk) {
          fileHunks.push(currentHunk)
        }
        currentHunk = {
          oldStart: parseInt(hunkMatch[1] ?? '0', 10),
          oldLines: parseInt(hunkMatch[2] ?? '1', 10),
          newStart: parseInt(hunkMatch[3] ?? '0', 10),
          newLines: parseInt(hunkMatch[4] ?? '1', 10),
          lines: [],
        }
        continue
      }

      // Skip binary file markers and other metadata. `---`/`+++` are the file
      // header only before the first hunk; inside one they are a removed line
      // starting with `--` or an added line starting with `++`.
      if (
        line.startsWith('index ') ||
        (!currentHunk && (line.startsWith('---') || line.startsWith('+++'))) ||
        line.startsWith('new file') ||
        line.startsWith('deleted file') ||
        line.startsWith('old mode') ||
        line.startsWith('new mode') ||
        line.startsWith('Binary files')
      ) {
        continue
      }

      // Add diff lines to current hunk (with line limit)
      if (
        currentHunk &&
        (line.startsWith('+') ||
          line.startsWith('-') ||
          line.startsWith(' ') ||
          line === '')
      ) {
        // Stop adding lines once we hit the limit
        if (lineCount >= MAX_LINES_PER_FILE) {
          continue
        }
        // Force a flat string copy to break V8 sliced string references.
        // When split() creates lines, V8 creates "sliced strings" that reference
        // the parent. This keeps the entire parent string (~MBs) alive as long as
        // any line is retained. Using '' + line forces a new flat string allocation,
        // unlike slice(0) which V8 may optimize to return the same reference.
        currentHunk.lines.push('' + line)
        lineCount++
      }
    }

    // Don't forget the last hunk
    if (currentHunk) {
      fileHunks.push(currentHunk)
    }

    if (fileHunks.length > 0) {
      result.set(filePath, fileHunks)
    }
  }

  return result
}

/**
 * Build a single all-added hunk from a new/untracked file's full content, so
 * the reviewer can show it as an all-green diff. `git diff HEAD` omits
 * untracked files, so they otherwise have no hunks at all. Mirrors
 * parseGitDiff's hunk shape: lines are '+'-prefixed and flat-copied (`'' + l`)
 * to break V8 sliced-string references, and capped at MAX_LINES_PER_FILE under
 * a header that counts them all.
 */
export function buildAddedFileHunks(content: string): StructuredPatchHunk[] {
  if (!content) return []
  const lines = content.split('\n')
  // Drop the trailing empty element from a final newline so we don't render a
  // phantom blank added line at EOF.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const added = lines.slice(0, MAX_LINES_PER_FILE).map(l => '+' + l)
  if (added.length === 0) return []
  return [
    { oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: added },
  ]
}

/**
 * Whether the line cap cut these hunks: one of them holds fewer lines, on
 * either side, than its header counts.
 */
export function isCutAtLineCap(hunks: readonly StructuredPatchHunk[]): boolean {
  return hunks.some(({ oldLines, newLines, lines }) => {
    const added = lines.filter(line => line.startsWith('+')).length
    const removed = lines.filter(line => line.startsWith('-')).length
    const context = lines.length - added - removed
    return context + removed < oldLines || context + added < newLines
  })
}

/**
 * Untracked file names, gitignored ones excluded (no content reading), or null
 * when git could not list them.
 */
async function listUntrackedFiles(cwd?: string): Promise<string[] | null> {
  const { stdout, code } = await runGit(
    ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard'],
    cwd,
  )
  return code === 0 ? stdout.trim().split('\n').filter(Boolean) : null
}

/**
 * Parse git diff --shortstat output into stats.
 * Format: " 1648 files changed, 52341 insertions(+), 8123 deletions(-)"
 *
 * This is O(1) memory regardless of diff size - git computes totals without
 * loading all content. Used as a quick probe before expensive operations.
 */
export function parseShortstat(stdout: string): GitDiffStats | null {
  // Match: "N files changed" with optional ", N insertions(+)" and ", N deletions(-)"
  const match = stdout.match(
    /(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/,
  )
  if (!match) return null
  return {
    filesCount: parseInt(match[1] ?? '0', 10),
    linesAdded: parseInt(match[2] ?? '0', 10),
    linesRemoved: parseInt(match[3] ?? '0', 10),
  }
}

/** Short leash: this runs on a footer poll, so a slow repo must not pile up. */
const SHORTSTAT_TIMEOUT_MS = 2000

export type DiffStatSummary = {
  /**
   * Working tree + index vs HEAD. Tracked files only — `git diff` cannot see
   * an untracked file, so a brand-new file counts zero here until it is added.
   */
  uncommitted: GitDiffStats | null
  /**
   * Merge-base with the branch's base (the default branch, or the one below in
   * a stack) → working tree, i.e. everything this
   * branch carries over its base, committed and not. Null while HEAD sits on
   * the base branch, where merge-base IS HEAD and this would only repeat
   * `uncommitted`; the two are mutually exclusive, never both set.
   */
  branch: GitDiffStats | null
  /** Display label for the branch comparison's base (e.g. `main`). */
  branchBase: string | null
}

const EMPTY_DIFF_STAT_SUMMARY: DiffStatSummary = {
  uncommitted: null,
  branch: null,
  branchBase: null,
}

/** Which single `git diff` the readout needs, and what to label it. */
export type DiffStatScope =
  | { kind: 'branch'; against: string; base: string }
  | { kind: 'uncommitted' }

/**
 * Pick the one comparison worth running, given HEAD and its merge-base with
 * the default branch. Split out from the plumbing because it is the only real
 * decision here and it has three collapsing cases: merge-base failed (detached
 * HEAD, shallow clone, no such base), merge-base IS HEAD (sitting on the base
 * branch), or a branch that has actually diverged. Only the last is worth
 * diffing against anything but HEAD — in the others `diff <mergeBase>` and
 * `diff HEAD` are the same command spelled differently.
 *
 * Compares SHAs rather than the resulting line counts: `+8 -1` measured from
 * two different refs can coincide, and collapsing on that would silently
 * relabel a real branch total as merely uncommitted.
 */
export function chooseDiffStatScope(
  head: string,
  mergeBase: string | null,
  base: string,
): DiffStatScope {
  if (!mergeBase || !head || mergeBase === head) return { kind: 'uncommitted' }
  return { kind: 'branch', against: mergeBase, base }
}

/**
 * One `--shortstat` probe for the prompt's diff readout, plus the merge-base
 * lookup that decides which one to take. `--shortstat` is O(1) in memory — git
 * totals without materializing the diff — and measures in single milliseconds
 * warm, which is what makes it affordable on a poll.
 *
 * Fails open: every git failure degrades to reporting less, never to throwing
 * on the render path.
 */
export async function fetchDiffStatSummary(
  readParentBranch: () => Promise<string | undefined> = getKnownParentBranch,
): Promise<DiffStatSummary> {
  if (!(await getIsGit())) return EMPTY_DIFF_STAT_SUMMARY
  const gitRoot = findGitRoot(getCwd())
  if (!gitRoot) return EMPTY_DIFF_STAT_SUMMARY

  // The branch base: CLAUDIN_BASE_REF when set externally, else the branch
  // below in a stack, else the default branch.
  const external = process.env.CLAUDIN_BASE_REF
  const parent = external ? undefined : await readParentBranch()
  const mergeBaseWith = async (ref: string): Promise<string | null> => {
    const { code, stdout } = await runGit(
      ['--no-optional-locks', 'merge-base', 'HEAD', ref],
      gitRoot,
      SHORTSTAT_TIMEOUT_MS,
    )
    return code === 0 ? stdout.trim() : null
  }
  const head = (await getHead()).trim()
  // A teammate's branch below may exist only on the remote.
  const parentMergeBase = parent
    ? ((await mergeBaseWith(parent)) ?? (await mergeBaseWith(`origin/${parent}`)))
    : null
  const base = parentMergeBase && parent ? parent : external || (await getDefaultBranch())
  const scope = chooseDiffStatScope(head, parentMergeBase ?? (await mergeBaseWith(base)), base)

  const diff = await runGit(
    [
      '--no-optional-locks',
      'diff',
      '--shortstat',
      scope.kind === 'branch' ? scope.against : 'HEAD',
    ],
    gitRoot,
    SHORTSTAT_TIMEOUT_MS,
  )
  const stats = diff.code === 0 ? parseShortstat(diff.stdout) : null
  if (!stats) return EMPTY_DIFF_STAT_SUMMARY
  return scope.kind === 'branch'
    ? { uncommitted: null, branch: stats, branchBase: scope.base }
    : { uncommitted: stats, branch: null, branchBase: null }
}
