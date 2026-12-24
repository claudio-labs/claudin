import { execFileNoThrowWithCwd } from 'src/shared/proc/execFileNoThrow.js'
import { gitExe } from 'src/vcs/git/git.js'
import { withGitWorktreeMutationLock } from 'src/vcs/git/worktree/mutationLock.js'

/**
 * Remove a worktree's directory; its branch stays. Never `--force`: git itself
 * refuses one with modified or untracked files, which no screen can give back.
 * Throws git's own message.
 */
export async function removeWorktree(repoRoot: string, path: string): Promise<void> {
  const { code, stderr } = await withGitWorktreeMutationLock(repoRoot, () =>
    execFileNoThrowWithCwd(gitExe(), ['worktree', 'remove', path], { cwd: repoRoot }),
  )
  if (code !== 0) throw new Error(stderr.trim().split('\n')[0] || 'git could not remove it')
}
