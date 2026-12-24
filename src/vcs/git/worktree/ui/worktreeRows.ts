/**
 * The /worktree list's rows, decided without rendering: what each column says
 * and why a worktree cannot be removed. WorktreesScreen only lays these out.
 */
import { basename, sep } from 'path'
import type { LiveSession } from 'src/sessions/concurrentSessions.js'
import { plural } from 'src/shared/text/stringUtils.js'
import type { Worktree } from 'src/vcs/git/worktree/listWorktrees.js'
import type { WorktreeChanges } from 'src/vcs/git/worktree/worktreeChanges.js'

export type WorktreeRow = {
  worktree: Worktree
  name: string
  branch: string
  /** `3 changed`, `clean`, `gone`; '' until it was read. */
  state: string
  /** `↑2 ↓1`, '' in step with its remote or without one. */
  sync: string
  /** The session of this process works in it. */
  current: boolean
  /** Other claudin processes working in it. */
  heldBy: number[]
}

export type WorktreeRowsInput = {
  worktrees: readonly Worktree[]
  /** By path; undefined while it is read, null when git could not say. */
  changes: ReadonlyMap<string, WorktreeChanges | null>
  liveElsewhere: readonly LiveSession[]
  /** The root of the checkout this session works in. */
  currentRoot: string
}

/** The checkout `dir` is in: the deepest, since worktrees sit inside the main one. */
function checkoutOf(dir: string, worktrees: readonly Worktree[]): Worktree | undefined {
  return worktrees
    .filter(w => dir === w.path || dir.startsWith(w.path + sep))
    .sort((a, b) => b.path.length - a.path.length)[0]
}

function stateLabel(worktree: Worktree, changes: WorktreeChanges | null | undefined): string {
  if (worktree.prunable !== undefined) return 'gone'
  if (!changes) return ''
  return changes.files === 0 ? 'clean' : `${changes.files} changed`
}

export function buildWorktreeRows({
  worktrees,
  changes,
  liveElsewhere,
  currentRoot,
}: WorktreeRowsInput): WorktreeRow[] {
  const current = checkoutOf(currentRoot, worktrees)
  return worktrees
    .filter(worktree => !worktree.bare)
    .map(worktree => {
      const known = changes.get(worktree.path)
      return {
        worktree,
        name: basename(worktree.path),
        branch: worktree.branch ?? (worktree.head ? `detached at ${worktree.head.slice(0, 7)}` : ''),
        state: stateLabel(worktree, known),
        sync: [known?.ahead ? `↑${known.ahead}` : '', known?.behind ? `↓${known.behind}` : '']
          .filter(Boolean)
          .join(' '),
        current: worktree === current,
        heldBy: liveElsewhere
          .filter(live => checkoutOf(live.cwd, worktrees) === worktree)
          .map(live => live.pid),
      }
    })
}

/** Why a worktree cannot be removed from the list, or undefined when it can. */
export function removalRefusal(row: WorktreeRow): string | undefined {
  if (row.worktree.main) return 'This is the main checkout.'
  if (row.current) return 'This session works in it. Enter another one first.'
  if (row.heldBy.length > 0) {
    return `Open in another claudin (${row.heldBy.map(pid => `pid ${pid}`).join(', ')}). Quit it there to remove it.`
  }
  if (row.worktree.locked !== undefined) {
    return `Locked${row.worktree.locked ? `: ${row.worktree.locked}` : ''}. \`git worktree unlock\` lets it go.`
  }
  // Its directory is gone, so there is nothing left in it to lose.
  if (row.state === 'gone') return undefined
  if (row.state === '') return 'Still reading what is in it.'
  if (row.state !== 'clean') {
    const files = Number.parseInt(row.state, 10)
    return `It has ${files} uncommitted ${plural(files, 'file')}. Commit or stash ${files === 1 ? 'it' : 'them'} first.`
  }
  return undefined
}
