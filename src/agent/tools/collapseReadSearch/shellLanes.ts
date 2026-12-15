// The shell lanes (Bash, Git) a fullscreen group counts as commands, and the ⎿ hint they show; moved from collapseReadSearch.ts.
import { extractBashCommentLabel } from 'src/tools/BashTool/commentLabel.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
import { GIT_TOOL_NAME } from 'src/tools/GitTool/prompt.js'

// ~5 lines × ~60 cols. Generous static cap — the renderer lets Ink wrap.
const MAX_HINT_CHARS = 300

/**
 * Format a bash command for the ⎿ hint. Drops blank lines, collapses runs of
 * inline whitespace, then caps total length. Newlines are preserved so the
 * renderer can indent continuation lines under ⎿.
 */
export function commandAsHint(command: string): string {
  const cleaned =
    '$ ' +
    command
      .split('\n')
      .map(l => l.replace(/\s+/g, ' ').trim())
      .filter(l => l !== '')
      .join('\n')
  return capHint(cleaned)
}

export function capHint(hint: string): string {
  return hint.length > MAX_HINT_CHARS
    ? hint.slice(0, MAX_HINT_CHARS - 1) + '…'
    : hint
}

/**
 * A tool whose calls join the group as shell commands (fullscreen only): the
 * commands a call runs, what its ⎿ hint says, and which command produced which
 * output, so the result can be scanned for commits, pushes and PRs. Looked up
 * by tool name, the way writeToolNames picks how to read a write result.
 */
export type ShellLane = {
  commands(input: unknown): string[]
  /** Only called with at least one command. */
  hint(commands: string[]): string
  outputs(commands: string[], result: unknown): { command: string; output: string }[]
  /**
   * Whether a call whose result errored leaves the group, as a failed write or
   * MCP call does, instead of folding its failure into the shell count.
   */
  breaksOutOnError: boolean
}

const BASH_LANE: ShellLane = {
  commands(input) {
    const command = (input as { command?: unknown } | undefined)?.command
    return typeof command === 'string' && command !== '' ? [command] : []
  },
  // Prefer the stripped `# comment` if present (it's what Claude wrote for the
  // human — same trigger as the comment-as-label tool-use render).
  hint: ([command]) => extractBashCommentLabel(command!) ?? commandAsHint(command!),
  outputs([command], result) {
    const out = result as { stdout?: string; stderr?: string } | undefined
    if (!out?.stdout && !out?.stderr) return []
    // git push writes the ref update to stderr — scan both streams.
    const combined = (out.stdout ?? '') + '\n' + (out.stderr ?? '')
    return [{ command: command!, output: combined }]
  },
  breaksOutOnError: false,
}

/**
 * The Git tool runs a list of commands and keeps each one's output apart, so a
 * batch counts once per command and every outcome is scanned against its own.
 * A failed batch leaves the group: its row is the only place that shows which
 * command failed and which never ran.
 */
const GIT_LANE: ShellLane = {
  commands(input) {
    const commands = (input as { commands?: unknown } | undefined)?.commands
    return Array.isArray(commands)
      ? commands.filter((c): c is string => typeof c === 'string' && c !== '')
      : []
  },
  // The list the tool's verbose header shows, behind the shell's `$`.
  hint: commands => commandAsHint(commands.map(c => oneLineCommand(c)).join(' · ')),
  outputs(_commands, result) {
    const outcomes = (
      result as { outcomes?: { command: string; output: string }[] } | undefined
    )?.outcomes
    return Array.isArray(outcomes)
      ? outcomes.map(o => ({ command: o.command, output: o.output }))
      : []
  },
  breaksOutOnError: true,
}

const SHELL_LANES = new Map<string, ShellLane>([
  [BASH_TOOL_NAME, BASH_LANE],
  [GIT_TOOL_NAME, GIT_LANE],
])

export function getShellLane(toolName: string): ShellLane | undefined {
  return SHELL_LANES.get(toolName)
}
