/**
 * Whether a session follows its shell into, or out of, a git worktree.
 *
 * A model makes a worktree with `git worktree add` and `cd`s there far more
 * often than it calls EnterWorktree (34 sessions worked in one, 3 had entered
 * it: 216 transcripts, 2026-12-23), so the `cd` counts as entering. And one
 * `cd <main checkout> && …` used to move the shell there for good: 77 times in
 * those sessions, for a median of 21 transcript entries, 12 of them never
 * back. In a worktree session such a `cd` lasts one command.
 *
 * The decision only; settleShellCwd (src/tools/shared/) carries it out.
 */
import { basename, sep } from 'path'
import { findCanonicalGitRoot, findGitRoot } from 'src/vcs/git/git.js'
import { isEphemeralWorktreeSlug } from 'src/vcs/git/worktree/slugNaming.js'

/** A working tree and the repository it belongs to: two paths when linked. */
export type Checkout = { root: string; repo: string }

export type WorktreeFollow =
  | { kind: 'stay' }
  /** The shell went into another worktree of the repo: the session goes too. */
  | { kind: 'adopt'; worktreePath: string }
  /** It went to the main checkout, or an agent's worktree: back to `to`. */
  | { kind: 'return'; to: string }

export function decideWorktreeFollow({
  before,
  after,
  sessionRoot,
  inWorktree,
  locate,
}: {
  /** The shell's directory when the command started, and when it ended. */
  before: string
  after: string
  sessionRoot: string
  /** Whether the session entered a worktree; `sessionRoot` is then its root. */
  inWorktree: boolean
  locate: (dir: string) => Checkout | null
}): WorktreeFollow {
  if (!inWorktree && before === after) return { kind: 'stay' }

  const home = locate(sessionRoot)
  const here = locate(after)
  if (!home || !here || here.repo !== home.repo || here.root === home.root) {
    return { kind: 'stay' }
  }
  if (here.root !== here.repo && !isEphemeralWorktreeSlug(basename(here.root))) {
    return { kind: 'adopt', worktreePath: here.root }
  }
  if (!inWorktree) return { kind: 'stay' }
  const beforeIsHome = before === home.root || before.startsWith(home.root + sep)
  return { kind: 'return', to: beforeIsHome ? before : sessionRoot }
}

export function locateCheckout(dir: string): Checkout | null {
  const root = findGitRoot(dir)
  const repo = findCanonicalGitRoot(dir)
  return root && repo ? { root, repo } : null
}
