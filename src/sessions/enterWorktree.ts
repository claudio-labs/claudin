/**
 * Enter and leave worktrees, whoever asks: the EnterWorktree and ExitWorktree
 * tools, a shell `cd` (settleShellCwd.ts) and the /worktree screen.
 *
 * Leaving always goes back to where the session started, however many
 * worktrees it went through.
 */
import { resolve } from 'path'
import { getOriginalCwd, getSessionId } from 'src/platform/bootstrap/state.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { enterWorktreeRoot, leaveWorktreeRoot } from 'src/sessions/rerootSession.js'
import { saveWorktreeState } from 'src/sessions/sessionStorage.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { findCanonicalGitRoot } from 'src/vcs/git/git.js'
import {
  attachExistingWorktree,
  createWorktreeForSession,
  getCurrentWorktreeSession,
  type WorktreeSession,
} from 'src/vcs/git/worktree.js'
import type { Worktree } from 'src/vcs/git/worktree/listWorktrees.js'

function sessionHome(): string {
  return getCurrentWorktreeSession()?.originalCwd ?? getOriginalCwd()
}

/** Create a worktree under `.claudin/worktrees/` and move the session into it. */
export async function enterNewWorktree(name: string): Promise<WorktreeSession> {
  const originalCwd = sessionHome()
  // Made from the main checkout: from inside a worktree, git would nest it.
  const cwd = getCwd()
  const mainRepoRoot = findCanonicalGitRoot(cwd) ?? cwd
  process.chdir(mainRepoRoot)
  setCwd(mainRepoRoot)
  try {
    const session = { ...(await createWorktreeForSession(getSessionId(), name)), originalCwd }
    enterWorktreeRoot(session)
    return session
  } catch (e) {
    process.chdir(getOriginalCwd())
    setCwd(cwd)
    throw e
  }
}

/**
 * Move the session into a worktree that is already there. `cwd` is where the
 * shell stands inside it, its root by default.
 */
export async function enterExistingWorktree(path: string, cwd?: string): Promise<WorktreeSession> {
  const session = await attachExistingWorktree(resolve(getCwd(), path), getSessionId(), sessionHome())
  enterWorktreeRoot(session, cwd)
  return session
}

/**
 * Move the session to a checkout `git worktree list` named: into a linked one,
 * or back to the main one. Returns what to tell the user.
 */
export async function goToCheckout(checkout: Worktree): Promise<string> {
  if (!checkout.main) {
    const { worktreeName, worktreeBranch } = await enterExistingWorktree(checkout.path)
    return `This session now works in the worktree ${worktreeName}${worktreeBranch ? ` (branch ${worktreeBranch})` : ''}`
  }
  if (!getCurrentWorktreeSession()) {
    throw new Error('This session was started in a worktree. /cd moves it to the main checkout.')
  }
  leaveWorktree()
  return `This session is back in ${getOriginalCwd()}`
}

/** Move the session out of its worktree, which stays on disk. */
export function leaveWorktree(originalCwd: string = sessionHome()): void {
  saveWorktreeState(null)
  leaveWorktreeRoot(originalCwd)
}
