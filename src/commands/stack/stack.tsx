import * as React from 'react'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { goToCheckout } from 'src/sessions/enterWorktree.js'
import { openBrowser } from 'src/shared/browser.js'
import type { LocalJSXCommandCall } from 'src/shared/types/command.js'
import { findGitRoot } from 'src/vcs/git/git.js'
import { listWorktrees } from 'src/vcs/git/worktree/listWorktrees.js'
import { checkOutBranch, runStackAction, type StackAction } from 'src/vcs/stack/runStackAction.js'
import { readStack } from 'src/vcs/stack/stackView.js'
import { StackScreen } from 'src/vcs/stack/ui/StackScreen.js'

/** What the model is asked to do about a conflict the user ran into. */
export function conflictPrompt(action: StackAction): string {
  const command = `gh stack ${action.args.join(' ')}`
  return action.id === 'sync'
    ? `The user ran \`${command}\` from /stack and it met a conflict. It put every branch back and pushed nothing. Run \`gh stack rebase\`, resolve the conflicts it stops on and continue with \`gh stack rebase --continue\` until it is done. Do not push: tell the user when the stack is ready to sync.`
    : `The user ran \`${command}\` from /stack and it stopped on a conflict, which is in the working tree now. Resolve it, stage the files and run \`gh stack rebase --continue\`, again until it is done. Do not push.`
}

export const call: LocalJSXCommandCall = async onDone => {
  const root = findGitRoot(getOriginalCwd())
  if (!root) {
    onDone('Not in a git repository, so there is no stack.', { display: 'system' })
    return null
  }
  return (
    <StackScreen
      readStack={readStack}
      onCheckOut={async (branch, stack) => {
        // git keeps a branch to one checkout: when another has it, go there.
        const holder = (await listWorktrees(root)).find(w => w.branch === branch.name && w.path !== root)
        if (holder) {
          onDone(await goToCheckout(holder), { display: 'system' })
          return
        }
        await checkOutBranch(branch, stack.tracked)
        onDone(`Switched to ${branch.name}`, { display: 'system' })
      }}
      runAction={runStackAction}
      onConflict={(action, output) =>
        onDone(output, { shouldQuery: true, metaMessages: [conflictPrompt(action)] })
      }
      openUrl={openBrowser}
      onCancel={() => onDone(undefined, { display: 'skip' })}
    />
  )
}
