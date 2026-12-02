/**
 * Command semantics configuration for interpreting exit codes in different contexts.
 *
 * Many commands use exit codes to convey information other than just success/failure.
 * For example, grep returns 1 when no matches are found, which is not an error condition.
 */

import { LEFTOVER_NEW_LINE_RE, splitCommandWithOperators } from 'src/platform/bash/commands.js'

export type CommandSemantic = (
  exitCode: number,
  stdout: string,
  stderr: string,
) => {
  isError: boolean
  message?: string
  /**
   * The command only asks — does it match, is it set, do they differ — so a
   * non-zero exit its rule does not call an error is the answer, not a step
   * left undone. `find` is not one: its 1 can mean a `-delete` or `-exec`
   * did not happen. Gates that judge the real exit read this (isQueryAnswer).
   */
  query: boolean
}

/**
 * Default semantic: treat only 0 as success, everything else as error
 */
const DEFAULT_SEMANTIC: CommandSemantic = (exitCode, _stdout, _stderr) => ({
  isError: exitCode !== 0,
  message:
    exitCode !== 0 ? `Command failed with exit code ${exitCode}` : undefined,
  query: false,
})

/**
 * Command-specific semantics
 */
const COMMAND_SEMANTICS: Map<string, CommandSemantic> = new Map<string, CommandSemantic>([
  // grep: 0=matches found, 1=no matches, 2+=error
  [
    'grep',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'No matches found' : undefined,
      query: true,
    }),
  ],

  // ripgrep has same semantics as grep
  [
    'rg',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'No matches found' : undefined,
      query: true,
    }),
  ],

  // find: 0=success, 1=partial success (some dirs inaccessible), 2+=error.
  // Not a query: the part that did not succeed may be a -delete or an -exec.
  [
    'find',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message:
        exitCode === 1 ? 'Some directories were inaccessible' : undefined,
      query: false,
    }),
  ],

  // diff: 0=no differences, 1=differences found, 2+=error
  [
    'diff',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'Files differ' : undefined,
      query: true,
    }),
  ],

  // test/[: 0=condition true, 1=condition false, 2+=error
  [
    'test',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'Condition is false' : undefined,
      query: true,
    }),
  ],

  // [ is an alias for test
  [
    '[',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'Condition is false' : undefined,
      query: true,
    }),
  ],

  // pgrep: 0=matched, 1=no process matched, 2+=error
  [
    'pgrep',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'No process matched' : undefined,
      query: true,
    }),
  ],

  // printenv NAME…: 0=all set, 1=a named variable is unset, 2+=error
  [
    'printenv',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'A named variable is not set' : undefined,
      query: true,
    }),
  ],

  // which: 0=all found, N=N of the names are missing (GNU counts them;
  // debianutils says 1), 126+=the shell's own failures
  [
    'which',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 126,
      message:
        exitCode >= 1 && exitCode < 126
          ? 'Some names were not found'
          : undefined,
      query: true,
    }),
  ],

  // wc, head, tail, cat, etc.: these typically only fail on real errors
  // so we use default semantics
])

/**
 * Get the semantic interpretation for a command
 */
function getCommandSemantic(command: string): CommandSemantic {
  const semantic = COMMAND_SEMANTICS.get(exitDeterminingCommand(command))
  return semantic !== undefined ? semantic : DEFAULT_SEMANTIC
}

const WHITESPACE_RE = /\s+/

/**
 * Extract just the command name (first word) from a single command string.
 */
function extractBaseCommand(command: string): string {
  return command.trim().split(WHITESPACE_RE)[0] || ''
}

/** What joins two commands; everything else stays inside its command. */
const COMMAND_JOINS: ReadonlySet<string> = new Set([
  '&&',
  '||',
  ';',
  ';;',
  '|',
  '|&',
  '&',
])

/** Opens a nesting whose joins belong to the command around it. */
const NESTING_OPENERS: ReadonlySet<string> = new Set(['<(', '>(', '('])

/** A redirection: the word after it is its target, not a command. */
const REDIRECTIONS: ReadonlySet<string> = new Set([
  '>',
  '>>',
  '>&',
  '>|',
  '&>',
  '<',
  '<&',
  '<<',
  '<<<',
  '<>',
])

/** Commands that cannot fail, so ending a `&&` run they add nothing to its status. */
const STATUS_NEUTRAL_TAILS: ReadonlySet<string> = new Set([
  'echo',
  'printf',
  'true',
  ':',
])

type ChainedCommand = { name: string; joinedBy: string | null }

/** A newline the tokenizer left on the word after an operator, split off. */
const NEWLINE = '\n'

/**
 * The line's tokens without its `#` comments. The tokenizer reads a comment
 * to the end of the whole input, so whatever follows the comment's own
 * newline is tokenized again. A newline after an operator comes back as
 * `NEWLINE` instead of the placeholder it was left as.
 */
function commandTokens(command: string): string[] {
  return splitCommandWithOperators(command).flatMap(token => {
    if (token.startsWith('#')) {
      const newline = token.indexOf('\n')
      return newline === -1 ? [] : commandTokens(token.slice(newline + 1))
    }
    const leftover = LEFTOVER_NEW_LINE_RE.exec(token)
    if (leftover === null) return [token]
    const word = token.slice(leftover[0].length)
    return word === '' ? [NEWLINE] : [NEWLINE, word]
  })
}

/**
 * The commands of a line in order, each with the join before it. A process
 * substitution stays inside the command it feeds — `diff <(sort a) <(sort b)`
 * is one `diff`, and `echo $(…)` one `echo` — and so does a redirection and
 * its target, `> >(tee log)` included. The tokenizer splits two words apart
 * only at a newline, which bash reads as `;`, and a newline after an operator
 * or a substitution's `)` comes as `NEWLINE`; a word right after the `)` is on
 * its line, still that command's argument (`diff <(sort a) b`).
 */
function chainedCommands(command: string): ChainedCommand[] {
  const commands: ChainedCommand[] = []
  const multiline = command.includes('\n')
  let depth = 0
  let pendingJoin: string | null = null
  let afterWord = false
  let expectTarget = false
  const start = (name: string) => {
    commands.push({
      name,
      joinedBy: commands.length === 0 ? null : (pendingJoin ?? ';'),
    })
    pendingJoin = null
  }
  for (const token of commandTokens(command)) {
    if (depth > 0) {
      if (NESTING_OPENERS.has(token)) depth++
      else if (token === ')') depth--
      afterWord = false
      continue
    }
    if (token === NEWLINE) {
      // After `&&` or `|` it joins nothing; after a `)` it ends the command.
      pendingJoin ??= ';'
      afterWord = false
      continue
    }
    if (COMMAND_JOINS.has(token)) {
      pendingJoin = token
      afterWord = false
      continue
    }
    if (NESTING_OPENERS.has(token)) {
      // A subshell starts a command of its own; after a word it is that
      // word's substitution.
      // `> >(tee log)`: the substitution is the redirection's target.
      expectTarget = false
      if (commands.length === 0 || pendingJoin !== null) start(token)
      depth++
      continue
    }
    if (REDIRECTIONS.has(token)) {
      expectTarget = true
      afterWord = false
      continue
    }
    if (token === ')') {
      afterWord = false
      continue
    }
    if (expectTarget) {
      expectTarget = false
    } else if (commands.length === 0 || pendingJoin !== null || (afterWord && multiline)) {
      start(extractBaseCommand(token))
    }
    afterWord = true
  }
  return commands
}

/**
 * The command whose status the whole line exits with. Usually the last one,
 * with two exceptions that were costing answers (2026-12-01 census, E1): a
 * process substitution is part of the command it feeds, not a command of its
 * own, and an `echo`/`printf`/`true`/`:` ending a run of `&&` cannot fail, so
 * `diff a b && echo same` exits with diff's status. When that leaves a single
 * command, its rule reads the exit; otherwise the last command does, as it
 * always has — `cd d && grep x` stays lenient, `cd d && diff a b && echo
 * same` does not guess which of the two failed.
 *
 * May get it super wrong - don't depend on this for security.
 */
function exitDeterminingCommand(command: string): string {
  const commands = chainedCommands(command)
  const last = commands[commands.length - 1]
  if (last === undefined) return ''
  let end = commands.length
  while (
    end > 1 &&
    commands[end - 1]!.joinedBy === '&&' &&
    STATUS_NEUTRAL_TAILS.has(commands[end - 1]!.name)
  ) {
    end--
  }
  return end === 1 ? commands[0]!.name : last.name
}

/**
 * Interpret command result based on semantic rules
 */
export function interpretCommandResult(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string,
): {
  isError: boolean
  message?: string
} {
  const semantic = getCommandSemantic(command)
  const result = semantic(exitCode, stdout, stderr)

  return {
    isError: result.isError,
    message: result.message,
  }
}

/**
 * Whether `exitCode`, non-zero and not an error by `command`'s rule, is a
 * query's answer ("no match", "false", "not set") rather than a step that did
 * not happen. The model is told neither is an error; the response-chain guard
 * still stops the writes after the second kind (BashTool's `hiddenExit`).
 */
export function isQueryAnswer(command: string, exitCode: number): boolean {
  if (exitCode === 0) return false
  const verdict = getCommandSemantic(command)(exitCode, '', '')
  return verdict.query && !verdict.isError
}
