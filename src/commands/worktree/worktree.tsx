import * as React from 'react'
import { enterExistingWorktree, enterNewWorktree, leaveWorktree } from 'src/sessions/enterWorktree.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import type { LocalJSXCommandCall } from 'src/shared/types/command.js'
import { findCanonicalGitRoot, findGitRoot } from 'src/vcs/git/git.js'
import { getCurrentWorktreeSession } from 'src/vcs/git/worktree.js'
import { listWorktrees } from 'src/vcs/git/worktree/listWorktrees.js'
import { removeWorktree } from 'src/vcs/git/worktree/removeWorktree.js'
import { WorktreesScreen } from 'src/vcs/git/worktree/ui/WorktreesScreen.js'

export const call: LocalJSXCommandCall = async onDone => {
  const currentRoot = findGitRoot(getOriginalCwd())
  const repoRoot = findCanonicalGitRoot(getOriginalCwd())
  if (!currentRoot || !repoRoot) {
    onDone('Not in a git repository, so there are no worktrees.', { display: 'system' })
    return null
  }
  const moved = (name: string, branch?: string): void =>
    onDone(`This session now works in the worktree ${name}${branch ? ` (branch ${branch})` : ''}`, {
      display: 'system',
    })

  return (
    <WorktreesScreen
      loadWorktrees={() => listWorktrees(repoRoot)}
      currentRoot={currentRoot}
      onEnter={async ({ worktree, name, branch }) => {
        if (worktree.main && getCurrentWorktreeSession()) {
          leaveWorktree()
          onDone(`This session is back in ${getOriginalCwd()}`, { display: 'system' })
          return
        }
        if (worktree.main) {
          throw new Error('This session was started in a worktree. /cd moves it to the main checkout.')
        }
        await enterExistingWorktree(worktree.path)
        moved(name, branch)
      }}
      onCreate={async name => {
        const { worktreeName, worktreeBranch } = await enterNewWorktree(name)
        moved(worktreeName, worktreeBranch)
      }}
      onRemove={({ worktree }) => removeWorktree(repoRoot, worktree.path)}
      onCancel={() => onDone(undefined, { display: 'skip' })}
    />
  )
}
