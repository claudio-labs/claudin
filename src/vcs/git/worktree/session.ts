/**
 * The single source of truth for "which worktree is this session in".
 *
 * `currentWorktreeSession` is module-level MUTABLE state and must live in
 * exactly ONE module: two copies of the binding would mean two answers, and the
 * exit path (which removes a worktree) would then act on the wrong tree. Every
 * other module in worktree/ reads and writes it through the accessors
 * below — none of them declares its own copy.
 */

export type WorktreeSession = {
  originalCwd: string
  worktreePath: string
  worktreeName: string
  worktreeBranch?: string
  originalBranch?: string
  originalHeadCommit?: string
  sessionId: string
  tmuxSessionName?: string
  hookBased?: boolean
  /** How long worktree creation took (unset when resuming an existing worktree). */
  creationDurationMs?: number
  /** True if git sparse-checkout was applied via settings.worktree.sparsePaths. */
  usedSparsePaths?: boolean
  /**
   * True when the session entered a PRE-EXISTING worktree (not one we created):
   * the shell went there with a `cd`, or EnterWorktree got its `path`. Nothing
   * may remove an attached worktree — ExitWorktree and the exit of the CLI only
   * go back to the original directory, which stays a working directory.
   */
  attached?: boolean
}

let currentWorktreeSession: WorktreeSession | null = null
// When this process entered the current worktree. Tasks carry no cwd, so
// ExitWorktree takes a task started after this as one that may be running
// inside the worktree. Kept here rather than on WorktreeSession, whose shape
// is persisted to the transcript.
let enteredAtMs = 0

export function getCurrentWorktreeSession(): WorktreeSession | null {
  return currentWorktreeSession
}

export function getWorktreeEnteredAt(): number {
  return enteredAtMs
}

/**
 * Restore the worktree session on --resume. The caller must have already
 * verified the directory exists (via process.chdir) and set the bootstrap
 * state (cwd, originalCwd).
 *
 * This is also the setter the sibling modules use when they enter or leave a
 * worktree, since the binding above is private to this file. Setting the same
 * worktree again keeps its entered-at time.
 */
export function restoreWorktreeSession(session: WorktreeSession | null): void {
  if (session?.worktreePath !== currentWorktreeSession?.worktreePath) {
    enteredAtMs = session ? Date.now() : 0
  }
  currentWorktreeSession = session
}
