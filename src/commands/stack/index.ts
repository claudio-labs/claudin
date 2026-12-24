import type { Command } from 'src/commands/commands.js'

const stack: Command = {
  type: 'local-jsx',
  name: 'stack',
  description: 'Show the stack of pull requests this branch is in; rebase, sync or submit it',
  fullscreenLayout: true,
  load: () => import('src/commands/stack/stack.js'),
}

export default stack
