/**
 * How the shells word what they say themselves, for the code that reads it out
 * of a command's output: the output filter, which must not cut it
 * (outputFilter/Bash/cutShape.ts), and the tools that tell a program that
 * failed from one that never ran.
 *
 *   bash  /bin/bash: line 4: protoc: command not found
 *   zsh   (eval):1: command not found: protoc
 *   dash  /bin/sh: 1: protoc: not found          (`1: eval: protoc:` in an eval)
 */

/** bash, dash, busybox: the shell (`-bash` when it is a login one), maybe a line, or a script and its line. */
const SH_PREFIX = String.raw`(?:-?(?:\S*/)?(?:r?ba|da|z|k|a)?sh(?:: (?:line )?\d+)?|\S+\.(?:ba|z)?sh: (?:line )?\d+): (?:eval: )?`
/** zsh: the eval the Bash tool runs in, or the shell, then maybe the builtin, then the line. */
const ZSH_PREFIX = String.raw`(?:\(eval\)|zsh)(?::[\w.[-]+)?:\d+: `
/** zsh again, whose message is the same behind a function's name or none. */
const ZSH_NOT_FOUND = String.raw`(?:\S+:\d+|zsh): command not found: `

const SHELL_MESSAGE_RE = new RegExp(`^(?:${SH_PREFIX}|${ZSH_PREFIX}|${ZSH_NOT_FOUND})`)
const COMMAND_NOT_FOUND_RE = new RegExp(
  `^(?:${SH_PREFIX}([^\\s:]+): (?:command )?not found|${ZSH_NOT_FOUND}(\\S+))$`,
  'm',
)

/** Whether a line of output is the shell talking, not the program it ran. */
export function isShellMessage(line: string): boolean {
  return SHELL_MESSAGE_RE.test(line)
}

/** The command the shell says it could not find, or null. */
export function commandNotFound(output: string): string | null {
  const match = COMMAND_NOT_FOUND_RE.exec(output)
  return match?.[1] ?? match?.[2] ?? null
}
