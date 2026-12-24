import chalk from 'chalk'
import { useEffect, useState } from 'react'
import { useTheme } from 'src/terminal/design-system/ThemeProvider.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { describeCwdLocation } from 'src/vcs/git/cwdLocation.js'
import {
  buildBranchBorderSegment,
  buildBranchPill,
  buildCwdPill,
  buildPrPill,
  buildWorktreePill,
  resolveBranchBg,
  resolvePrBg,
  resolveWorktreeBg,
} from 'src/vcs/git/format-branch.js'
import { type PrReviewState } from 'src/vcs/git/ghPrStatus.js'
import { findCanonicalGitRoot, findGitRoot, getAheadBehind, getBranch } from 'src/vcs/git/git.js'
import { getTheme } from 'src/terminal/theme/theme.js'
import { isNamedAfterBranch } from 'src/vcs/git/cwdLocation.js'
import { usePrStack } from 'src/vcs/hooks/usePrStack.js'
import { usePrStatus } from 'src/vcs/hooks/usePrStatus.js'

export interface UseCwdBranchSegmentOptions {
  /** When a tool finishes (e.g. git push), trigger an immediate refresh. */
  isLoading?: boolean
  /** Skip polling entirely and return empty segments. Defaults to true. */
  enabled?: boolean
  /** Compute PR badge (number + review-state color) when available. */
  withPr?: boolean
}

export interface CwdBranchSegments {
  /** Standalone project pill `[ claudin ►]` — the repo root's folder name. */
  cwd: string
  /** Standalone worktree pill `[ <tree icon> name ►]`. Empty outside a linked worktree. */
  worktree: string
  /** Standalone branch pill `[◄ ⎇ branch (↑N) ►]`. Empty if no branch. */
  branch: string
  /**
   * Standalone PR pill `[◄ PR #n ►]`, with its place in a stack when it has
   * one. Empty if no PR or `withPr: false`.
   */
  pr: string
  /**
   * Legacy combined segment: cwd + branch + (PR text appended). Kept for
   * back-compat with callers (e.g. plan-mode sticky footer) that still want
   * the single pre-split rendering.
   */
  combined: string
}

const EMPTY_SEGMENTS: CwdBranchSegments = { cwd: '', worktree: '', branch: '', pr: '', combined: '' }

function colorizePrNumber(state: PrReviewState | null | undefined): (s: string) => string {
  switch (state) {
    case 'approved':
      return chalk.green
    case 'changes_requested':
      return chalk.red
    case 'pending':
      return chalk.yellow
    case 'merged':
      return chalk.magenta
    default:
      return chalk.dim
  }
}

/**
 * Returns the Powerline-style cwd / branch / PR segments used on the prompt
 * input border (and the plan-mode sticky footer via the `combined` field).
 *
 * Polls cwd/branch/ahead-behind every 2s (cache-hit fast path under getBranch);
 * PR status polled separately by `usePrStatus` only when `withPr` is true.
 *
 * Returns all-empty segments while disabled or before the first branch lookup
 * resolves — callers can use that to skip rendering and avoid a partial flash.
 */
export function useCwdBranchSegment(opts: UseCwdBranchSegmentOptions = {}): CwdBranchSegments {
  const { isLoading = false, enabled = true, withPr = false } = opts
  const cwd = getCwd()
  const [themeName] = useTheme()
  const [branch, setBranch] = useState<string>('')
  const [aheadBehind, setAheadBehind] = useState<{ ahead: number; behind: number }>({
    ahead: 0,
    behind: 0,
  })
  const pr = usePrStatus(isLoading, withPr && enabled)
  const inStack = usePrStack(withPr && enabled ? pr.url : null, branch, isLoading)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false

    const refresh = () => {
      getBranch()
        .then(b => {
          if (cancelled) return
          setBranch(prev => (prev === (b ?? '') ? prev : (b ?? '')))
        })
        .catch(() => {
          if (!cancelled) setBranch('')
        })
      getAheadBehind()
        .then(ab => {
          if (cancelled) return
          setAheadBehind(prev =>
            prev.ahead === ab.ahead && prev.behind === ab.behind ? prev : ab,
          )
        })
        .catch(() => {
          if (!cancelled) setAheadBehind({ ahead: 0, behind: 0 })
        })
    }

    refresh()
    const interval = setInterval(refresh, 2000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [cwd, isLoading, enabled])

  if (!enabled) return EMPTY_SEGMENTS

  const { project, worktree } = describeCwdLocation(
    findGitRoot(cwd),
    findCanonicalGitRoot(cwd),
    getOriginalCwd(),
    process.env.HOME || '',
  )
  const theme = getTheme(themeName)

  const place = inStack
    ? { position: inStack.stack.position, size: inStack.stack.size, needsRebase: inStack.needsRebase }
    : undefined
  const prPill =
    withPr && branch && pr.number !== null && pr.url !== null
      ? buildPrPill(pr.number, pr.reviewState, theme, pr.label ?? 'PR', pr.url, place)
      : ''
  // One name for both the worktree and its branch: one pill, with the
  // worktree's icon and the branch's counts.
  const isOneName = isNamedAfterBranch(worktree, branch)
  // When a branch pill follows, join the cwd's trailing arrow into the branch
  // pill's background (resolveBranchBg) so the two pills connect seamlessly —
  // or into the worktree pill's when one sits between them; likewise join the
  // branch's trailing arrow into the PR pill's gray bg (resolvePrBg) when present.
  const branchPill = buildBranchPill(
    isOneName ? worktree : branch,
    aheadBehind.ahead,
    aheadBehind.behind,
    theme,
    prPill ? resolvePrBg(theme) : undefined,
    isOneName,
  )
  const worktreePill = buildWorktreePill(
    isOneName ? '' : worktree,
    theme,
    branchPill ? resolveBranchBg(theme) : undefined,
  )
  const cwdPill = buildCwdPill(
    project,
    theme,
    worktreePill ? resolveWorktreeBg(theme) : branchPill ? resolveBranchBg(theme) : undefined,
  )

  let combined = buildBranchBorderSegment(
    project,
    branch,
    aheadBehind.ahead,
    aheadBehind.behind,
    theme,
  )
  if (withPr && pr.number !== null && pr.url !== null) {
    const colorize = colorizePrNumber(pr.reviewState)
    combined += '  ' + chalk.dim(pr.label ?? 'PR') + ' ' + colorize('#' + pr.number)
    if (place) {
      combined += ' ' + (place.needsRebase ? chalk.yellow : chalk.dim)(`${place.position}/${place.size}`)
    }
  }

  return { cwd: cwdPill, worktree: worktreePill, branch: branchPill, pr: prPill, combined }
}
