// Kept separate from WaitForTool.ts (like toolName.ts) so the permission
// dialog can show what a wait runs without pulling in the tool's dependencies.

/**
 * Everything the call will run, as one shell command: the setup and the poll
 * are judged together by every gate that reads a command — permissions, the
 * auto-mode classifier and the read-only check — and the permission dialog
 * shows them the same way.
 */
export function shellCommandOf(input: { command: string; setup?: string }): string {
  return input.setup ? `${input.setup} && ${input.command}` : input.command
}
