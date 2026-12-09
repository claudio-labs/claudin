import type { Command } from 'src/commands/commands.js'

const harness = {
  type: 'local-jsx',
  name: 'harness',
  description:
    "Choose which other agent's project config to read (Claude Code, Gemini CLI, opencode…)",
  argumentHint: '[agent|all|none]',
  load: () => import('src/commands/harness/harness.js'),
} satisfies Command

export default harness
