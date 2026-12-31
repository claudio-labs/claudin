/**
 * The three directory slots and the direct-connect server url.
 *
 * originalCwd, projectRoot and cwd are independent on purpose: projectRoot is
 * the session's identity (history, sessions, hooks) and is never moved by a
 * mid-session worktree switch, originalCwd is the checkout it works in
 * (instructions, skills, permissions), and cwd follows the shell.
 */
import { STATE } from 'src/platform/bootstrap/state/store.js'

export function getOriginalCwd(): string {
  return STATE.originalCwd
}

/**
 * Get the stable project root directory.
 * Unlike getOriginalCwd(), this is never updated by mid-session EnterWorktreeTool
 * (so history and sessions stay in one place when entering a throwaway worktree).
 * It IS set at startup by --worktree, since that worktree is the session's project.
 * Use for project identity (history, sessions, hooks) not file operations.
 */
export function getProjectRoot(): string {
  return STATE.projectRoot
}

export function setOriginalCwd(cwd: string): void {
  STATE.originalCwd = cwd.normalize('NFC')
}

/**
 * Only for --worktree startup flag and /cd. Mid-session EnterWorktreeTool must
 * NOT call this — history should stay anchored to where the session started.
 */
export function setProjectRoot(cwd: string): void {
  STATE.projectRoot = cwd.normalize('NFC')
}

export function getCwdState(): string {
  return STATE.cwd
}

export function setCwdState(cwd: string): void {
  STATE.cwd = cwd.normalize('NFC')
}
