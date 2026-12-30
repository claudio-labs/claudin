import type { StructuredPatchHunk } from 'diff'
import { useEffect, useMemo, useState } from 'react'
import {
  fetchGitDiff,
  fetchGitDiffHunks,
  type GitDiffResult,
  type GitDiffStats,
  isCutShort,
  type PerFileStats,
} from 'src/vcs/git/gitDiff.js'

export type DiffFile = {
  path: string
  linesAdded: number
  linesRemoved: number
  isBinary: boolean
  isLargeFile: boolean
  isTruncated: boolean
  isNewFile?: boolean
  isUntracked?: boolean
  /** Original path when git detected a rename. */
  renamedFrom?: string
  /** Its letters in `git status`, when that is the only place it shows (PerFileStats). */
  statusOnly?: string
}

export type DiffData = {
  stats: GitDiffStats | null
  files: DiffFile[]
  hunks: Map<string, StructuredPatchHunk[]>
  loading: boolean
}

/**
 * One changed file the way /diff lists it: git's counts, and what its hunks
 * (none when git sent none for it) say about how much of it can be shown.
 */
export function toDiffFile(
  path: string,
  stats: PerFileStats,
  hunks: StructuredPatchHunk[] | undefined,
): DiffFile {
  const isUntracked = stats.isUntracked ?? false
  const hasChangedLines = !stats.isBinary && !isUntracked && stats.added + stats.removed > 0
  return {
    path,
    linesAdded: stats.added,
    linesRemoved: stats.removed,
    isBinary: stats.isBinary,
    // Changed lines and nothing to show for them: the diff was too large.
    isLargeFile: hasChangedLines && !hunks,
    isTruncated: hunks !== undefined && isCutShort(hunks),
    isUntracked,
    ...(stats.renamedFrom ? { renamedFrom: stats.renamedFrom } : {}),
    ...(stats.statusOnly ? { statusOnly: stats.statusOnly } : {}),
  }
}

/**
 * Convert a raw GitDiffResult + on-demand hunks into the display file list.
 * Pure — shared by useDiffData (single repo) and useWorkspaceDiff (per root).
 */
export function gitDiffResultToFiles(
  diffResult: GitDiffResult,
  hunks: Map<string, StructuredPatchHunk[]>,
): DiffFile[] {
  return [...diffResult.perFileStats]
    .map(([path, stats]) => toDiffFile(path, stats, hunks.get(path)))
    .sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Hook to fetch git diff data on demand. Fetches both stats and hunks when the
 * component mounts. Pass `cwd` to diff a specific repo root (default: ambient).
 */
export function useDiffData(cwd?: string): DiffData {
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null)
  const [hunks, setHunks] = useState<Map<string, StructuredPatchHunk[]>>(
    new Map(),
  )
  const [loading, setLoading] = useState(true)

  // Fetch diff data on mount
  useEffect(() => {
    let cancelled = false

    async function loadDiffData() {
      try {
        // Fetch both stats and hunks
        const [statsResult, hunksResult] = await Promise.all([
          fetchGitDiff(cwd),
          fetchGitDiffHunks(cwd),
        ])

        if (!cancelled) {
          setDiffResult(statsResult)
          setHunks(hunksResult)
          setLoading(false)
        }
      } catch (_error) {
        if (!cancelled) {
          setDiffResult(null)
          setHunks(new Map())
          setLoading(false)
        }
      }
    }

    void loadDiffData()

    return () => {
      cancelled = true
    }
  }, [cwd])

  return useMemo(() => {
    if (!diffResult) {
      return { stats: null, files: [], hunks: new Map(), loading }
    }

    return {
      stats: diffResult.stats,
      files: gitDiffResultToFiles(diffResult, hunks),
      hunks,
      loading: false,
    }
  }, [diffResult, hunks, loading])
}
