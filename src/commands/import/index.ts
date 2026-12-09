import type { Command } from 'src/commands/commands.js'

const importCommand = {
  type: 'local-jsx',
  name: 'import',
  description:
    "Import your global config from another AI coding agent (a project's is read in place: /harness)",
  argumentHint: '[agent]',
  load: () => import('src/commands/import/import.js'),
} satisfies Command

export default importCommand
