/**
 * Where the main thread's shell stands once a command ended: in the worktree
 * it went into, back in the one the session works in, or back in the project
 * when it left it. Bash and PowerShell call it after every command; Git, which
 * cannot `cd`, only asks whether it removed the worktree.
 */
import { existsSync } from 'fs'
import { pathInAllowedWorkingPath } from 'src/permissions/filePermissions.js'
import { getOriginalCwd, getSessionId } from 'src/platform/bootstrap/state.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { enterWorktreeRoot, leaveWorktreeRoot } from 'src/sessions/rerootSession.js'
import { saveWorktreeState } from 'src/sessions/sessionStorage.js'
import { logForDebugging } from 'src/shared/debug.js'
import { shouldMaintainProjectWorkingDir } from 'src/shared/envUtils.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import type { ToolPermissionContext } from 'src/tools/Tool.js'
import { findGitRoot } from 'src/vcs/git/git.js'
import { attachExistingWorktree, getCurrentWorktreeSession } from 'src/vcs/git/worktree.js'
import { decideWorktreeFollow, locateCheckout } from 'src/vcs/git/worktree/followWorktree.js'

/**
 * End the worktree session whose worktree was removed under it, back in the
 * directory it came from. Returns the worktree's name, or null when there was
 * nothing to end.
 */
export function releaseRemovedWorktree(): string | null {
  const worktree = getCurrentWorktreeSession()
  if (!worktree || existsSync(worktree.worktreePath)) return null
  saveWorktreeState(null)
  try {
    leaveWorktreeRoot(worktree.originalCwd)
  } catch (e) {
    logForDebugging(`the directory the session came from is gone too: ${e}`, { level: 'warn' })
    return null
  }
  return worktree.worktreeName
}

/**
 * Returns what to append to the command's stderr: why the shell is not where
 * the command left it, or '' when it is.
 */
export async function settleShellCwd(
  startCwd: string,
  permissionContext: ToolPermissionContext,
): Promise<string> {
  const removed = releaseRemovedWorktree()
  if (removed !== null) {
    return resetNotice(`the worktree ${removed} is gone, and the session left it`)
  }

  const keepsProjectDir = shouldMaintainProjectWorkingDir()
  const worktree = getCurrentWorktreeSession()
  const cwd = getCwd()
  // `git worktree add x && cd x`: x may have been asked about before it was a
  // checkout, and remembered as part of the one above it.
  if (cwd !== startCwd) findGitRoot.cache.delete(cwd)

  const step = decideWorktreeFollow({
    before: startCwd,
    after: cwd,
    sessionRoot: getOriginalCwd(),
    inWorktree: worktree !== null,
    locate: locateCheckout,
  })
  try {
    if (step.kind === 'adopt' && !keepsProjectDir) {
      enterWorktreeRoot(
        await attachExistingWorktree(
          step.worktreePath,
          getSessionId(),
          worktree?.originalCwd ?? getOriginalCwd(),
        ),
        cwd,
      )
      return ''
    }
    if (step.kind === 'return' && worktree && !keepsProjectDir) {
      setCwd(step.to)
      return resetNotice(
        `this session works in the worktree ${worktree.worktreeName}. To leave it, call ExitWorktree({"action": "keep"})`,
      )
    }
  } catch (e) {
    // The worktree changed under the decision: the project rule still holds.
    logForDebugging(`settleShellCwd: could not ${step.kind}: ${e}`, { level: 'warn' })
  }

  if (keepsProjectDir) {
    setCwd(getOriginalCwd())
    return ''
  }
  // Fast path: originalCwd is unconditionally in allWorkingDirectories
  // (filesystem.ts), so when cwd hasn't moved, pathInAllowedWorkingPath is
  // trivially true — skip its syscalls for the no-cd common case.
  if (cwd === getOriginalCwd() || pathInAllowedWorkingPath(cwd, permissionContext)) {
    return ''
  }
  setCwd(getOriginalCwd())
  return resetNotice()
}

// BashToolResultMessage.tsx finds the line by its first words.
function resetNotice(why?: string): string {
  return `\nShell cwd was reset to ${getCwd()}${why ? `: ${why}` : ''}`
}
