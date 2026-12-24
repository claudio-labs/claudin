export function getExitWorktreeToolPrompt(): string {
  return `Leave the worktree this session is in and return the session to the original working directory.

## Scope

The session is in a worktree after EnterWorktree, or after a shell \`cd\` into one of the repository's worktrees. Only a worktree EnterWorktree created in this session can be removed. One you made with \`git worktree add\`, or that was there before, is left on disk whatever the \`action\`.

If the session is in no worktree, the tool is a **no-op**: it says so and takes no action. Filesystem state is unchanged.

## When to Use

- The user asks to "exit the worktree", "leave the worktree", "go back", or otherwise end the work there
- The rest of the task is in the main checkout. For one command there, \`cd\` in that command is enough: the shell comes back

## Parameters

- \`action\` (required): \`"keep"\` or \`"remove"\`
  - \`"keep"\` — leave the worktree directory and branch intact on disk. Use this if the user wants to come back to the work later, or if there are changes to preserve.
  - \`"remove"\` — delete the worktree directory, and its branch too unless a hook made the worktree or git refuses the delete; the result says if the branch could not be deleted. Use this for a clean exit when the work is done or abandoned.
- \`discard_changes\` (optional, default false): only meaningful with \`action: "remove"\`. If the worktree has uncommitted files or commits not on the original branch, the tool will REFUSE to remove it unless this is set to \`true\`. If the tool returns an error listing changes, confirm with the user before re-invoking with \`discard_changes: true\`. The tool also refuses while a task may be running in the worktree: wait for the task, or ask the user before stopping it, then call the tool again, or use \`keep\`. It refuses outright while another Claudin session is in the worktree.

## Behavior

- Restores the session's working directory to where it was before it entered the worktree
- Clears CWD-dependent caches (system prompt sections, memory files, plans directory) so the session state reflects the original directory
- If a tmux session was attached to the worktree: killed on \`remove\`, left running on \`keep\` (its name is returned so the user can reattach)
- Once exited, EnterWorktree can be called again to create a fresh worktree
`
}
