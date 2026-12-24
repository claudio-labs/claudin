import type { Command } from 'src/commands/commands.js'

const worktree: Command = {
  type: 'local-jsx',
  name: 'worktree',
  description: 'List, enter, create and remove git worktrees',
  aliases: ['worktrees'],
  fullscreenLayout: true,
  load: () => import('src/commands/worktree/worktree.js'),
}

export default worktree
