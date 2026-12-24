import * as React from 'react'
import { enterNewWorktree, goToCheckout } from 'src/sessions/enterWorktree.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import type { LocalJSXCommandCall } from 'src/shared/types/command.js'
import { findCanonicalGitRoot, findGitRoot } from 'src/vcs/git/git.js'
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

  return (
    <WorktreesScreen
      loadWorktrees={() => listWorktrees(repoRoot)}
      currentRoot={currentRoot}
      onEnter={async ({ worktree }) => onDone(await goToCheckout(worktree), { display: 'system' })}
      onCreate={async name => {
        const { worktreeName, worktreeBranch } = await enterNewWorktree(name)
        onDone(
          `Created the worktree ${worktreeName}${worktreeBranch ? ` (branch ${worktreeBranch})` : ''}. This session now works in it`,
          { display: 'system' },
        )
      }}
      onRemove={({ worktree }) => removeWorktree(repoRoot, worktree.path)}
      onCancel={() => onDone(undefined, { display: 'skip' })}
    />
  )
}
