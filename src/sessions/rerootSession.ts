import { getGitStatus, getSystemContext } from 'src/agent/context.js'
import { getPlansDirectory } from 'src/agent/plans/plans.js'
import { clearMemoryFileCaches } from 'src/memory/instructions/claudemd.js'
import { getPrivateMemPath } from 'src/memory/memdir/paths.js'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
  getSessionProjectDir,
  pinSessionProjectDir,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import { updateHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js'
import { updateSessionCwd } from 'src/sessions/concurrentSessions.js'
import { saveWorktreeState } from 'src/sessions/sessionStorage.js'
import { getProjectDir } from 'src/sessions/sessionStoragePortable.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { clearDynamicSkills } from 'src/skills/loadSkillsDir.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
import { findGitRoot, getIsGit } from 'src/vcs/git/git.js'
import { clearResolveGitDirCache } from 'src/vcs/git/gitFilesystem.js'
import { restoreWorktreeSession, type WorktreeSession } from 'src/vcs/git/worktree.js'

export type RerootResult = {
  previousCwd: string
  newCwd: string
}

// Where the session was before the last reroot, for `/cd -`. Session-scoped
// and deliberately not persisted: it is a convenience, not state to restore.
let previousSessionDir: string | null = null

export function getPreviousSessionDir(): string | null {
  return previousSessionDir
}

/**
 * Move the process cwd, the shell cwd and the session root (permissions,
 * plans, project settings) together. Returns the resolved path.
 *
 * Throws if the target does not exist (setCwd) or cannot be entered (chdir);
 * in both cases nothing has moved.
 */
function moveSessionRoot(targetDir: string): string {
  const previousCwd = getCwd()

  // setCwd first: it realpaths (matching `pwd -P`) and throws a friendly
  // error when the path is gone, and chdir should land on that same
  // resolved path rather than on the symlinked one.
  setCwd(targetDir)
  const newCwd = getCwd()
  try {
    process.chdir(newCwd)
  } catch (e) {
    setCwd(previousCwd)
    throw e
  }
  setOriginalCwd(newCwd)
  return newCwd
}

/**
 * /cd: move the whole session to `targetDir`, the project identity (skills,
 * history, auto-memory, hooks) included.
 *
 * A Bash `cd` moves only getCwd(); this is the re-root. Everything derived
 * from a directory is cached somewhere, so the caller gets a directory that
 * is consistent with the caches only because of clearRerootedCaches() below.
 *
 * Throws, with no session state moved, if the target cannot be entered.
 */
export function rerootSession(targetDir: string): RerootResult {
  const previousCwd = getCwd()
  // The project dir the transcript is already being written to, read BEFORE
  // originalCwd moves: getTranscriptPath() derives from originalCwd whenever
  // sessionProjectDir is null, so moving originalCwd without pinning it
  // splits the session's .jsonl across two project dirs (gh-30217 class).
  const transcriptDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  const newCwd = moveSessionRoot(targetDir)

  // The current session id goes back in unchanged. The sessionSwitched emit
  // drops a pending /loop wakeup; callers surface that to the user.
  switchSession(getSessionId(), transcriptDir)
  setProjectRoot(newCwd)
  previousSessionDir = previousCwd

  clearRerootedCaches()
  // Re-read hooks from the new directory's .claudin/settings.json.
  updateHooksConfigSnapshot()

  return { previousCwd, newCwd }
}

/**
 * Move the session into `session`'s worktree and record it there: this
 * process, the transcript (--resume goes back in) and the PID file other
 * sessions read. `cwd` is where the shell stands inside it, the worktree's
 * root by default.
 *
 * The project identity and its hooks stay with the project the session
 * started in; only /cd and --worktree move those. The instructions and the
 * skills are the worktree's.
 *
 * Throws, with no session state moved, if the worktree cannot be entered.
 */
export function enterWorktreeRoot(session: WorktreeSession, cwd?: string): void {
  const transcriptDir = getProjectDir(getOriginalCwd())
  moveSessionRoot(session.worktreePath)
  pinSessionProjectDir(transcriptDir)
  if (cwd !== undefined) setCwd(cwd)
  restoreWorktreeSession(session)
  saveWorktreeState(session)
  void updateSessionCwd(getCwd())
  clearCheckoutCaches()
  SandboxManager.refreshConfig()
}

/**
 * Move the session out of its worktree, back to `originalCwd`. The transcript
 * is left alone: whether --resume should forget the worktree is the caller's
 * (a mid-session /resume has already loaded the next session's).
 *
 * Throws if `originalCwd` is gone; the session has left the worktree anyway.
 */
export function leaveWorktreeRoot(originalCwd: string): void {
  // --worktree made the worktree the project too, and read its hooks (both in
  // setup.ts); entering one mid-session did neither. Putting back what was not
  // moved would take the project to wherever the session had been started.
  const projectIsWorktree = getProjectRoot() === getOriginalCwd()
  restoreWorktreeSession(null)
  try {
    const cwd = moveSessionRoot(originalCwd)
    void updateSessionCwd(cwd)
    if (projectIsWorktree) {
      setProjectRoot(cwd)
      updateHooksConfigSnapshot()
    }
  } finally {
    clearCheckoutCaches()
    SandboxManager.refreshConfig()
  }
}

/**
 * clearRerootedCaches, and the skills found below the checkout the session
 * leaves: the one it goes to has its own copy of each. /cd keeps them, as it
 * keeps the directory they are in.
 */
function clearCheckoutCaches(): void {
  clearDynamicSkills()
  clearRerootedCaches()
}

/**
 * Every cache that keys on — or was computed from — the directory the session
 * just left. One list for /cd and the worktree paths: while each had its own,
 * EnterWorktree cleared two of these, and the model was told the worktree's
 * directory under the main checkout's branch and commits.
 */
function clearRerootedCaches(): void {
  // Not the system prompt sections: the Environment section stays as
  // rendered and the new directory is announced at the tail (env_delta,
  // src/agent/prompts/envDelta.ts) — clearing them rewrote the whole cached
  // prefix on every /cd.
  clearMemoryFileCaches()
  getPlansDirectory.cache.clear?.()
  // Keyed on getProjectRoot(), which just moved.
  getPrivateMemPath.cache?.clear?.()
  // Memoized with no key at all: without this, moving between a repo and a
  // non-repo keeps the old answer for the rest of the process.
  getIsGit.cache?.clear?.()
  // Both remember the repo a path was in when it was first asked about, which
  // for a path `git worktree add` has since filled is the checkout above it.
  findGitRoot.cache.clear?.()
  clearResolveGitDirCache()
  // The subdir loader too (commands, agents), which it shares with the skills.
  skillChangeDetector.followSession()
  // The git status snapshot of the directory left behind. Both are stripped
  // from the system prompt and the first message (api.ts,
  // filterStaticDedupKeys) and reach the model as a git_status_delta at the
  // tail, so dropping them rewrites nothing cached. getUserContext stays:
  // its date line IS in the cached prefix, and claude_md_delta reads the
  // files again on its own.
  getGitStatus.cache.clear?.()
  getSystemContext.cache.clear?.()
}
