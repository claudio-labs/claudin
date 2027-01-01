/**
 * Command semantics configuration for interpreting exit codes in different contexts.
 *
 * Many commands use exit codes to convey information other than just success/failure.
 * For example, grep returns 1 when no matches are found, which is not an error condition.
 *
 * The line is read by the command whose status it exits with (readExit), and
 * that command's row may read its own words and the output: `ls` looks for a
 * line it listed, and a `git`/`gh` read takes the Git tool's reading of the
 * same exit, so the two tools cannot disagree about it.
 */

import { SIGPIPE_EXIT } from 'src/platform/bash/bashPipeCommand.js'
import { LEFTOVER_NEW_LINE_RE, splitCommandWithOperators } from 'src/platform/bash/commands.js'
import { readOnlyAnswer } from 'src/tools/GitTool/errors.js'
import { parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { parseBashCommand } from 'src/tools/shared/outputFilter/Bash/pipeline.js'

export type CommandSemantic = (
  exitCode: number,
  stdout: string,
  stderr: string,
  /** The command's own words, `git diff --quiet`, for a row that reads flags. */
  words: string,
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
  /** It did the rest: a `find` that could not read a directory. Nothing the model has to be told. */
  partial?: boolean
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

/** A line of the merged output that is not one of ls's own complaints. */
const LISTED_LINE_RE = /^(?!ls: )[^\n]*\S/m
const COMMAND_LOOKUP_RE = /^command\s+-[vV](?:\s|$)/

/**
 * `words` with every `$` bash would expand escaped. The Git tool's grammar
 * refuses an expansion, since it runs what it accepts byte for byte; here the
 * shell has expanded it already, and what the grammar is asked — which
 * subcommand, which flags — sits around it: `git diff --no-index $S/a b` is
 * still a diff of two paths.
 */
function expansionsEscaped(words: string): string {
  let out = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < words.length; i++) {
    const c = words[i]!
    if (c === '\\' && !inSingle) {
      out += c + (words[i + 1] ?? '')
      i++
      continue
    }
    if (c === "'" && !inDouble) inSingle = !inSingle
    else if (c === '"' && !inSingle) inDouble = !inDouble
    out += c === '$' && !inSingle ? '\\$' : c
  }
  return out
}

/**
 * git and gh: the Git tool's reading of the same exit (GitTool/errors.ts
 * `readOnlyAnswer`), for a command the git grammar calls a read — a write that
 * exits non-zero did not do its job, whatever it printed. A query's "found
 * nothing" is its answer. A condition's "no" (`merge-base --is-ancestor`, a
 * failed CI check) is not an error either, but the writes queued behind it
 * must still not run, so it is not a query. A `fatal:` line in the output
 * keeps the exit an error.
 */
const GIT_SEMANTIC: CommandSemantic = (exitCode, stdout, stderr, words) => {
  if (exitCode === 0) return DEFAULT_SEMANTIC(exitCode, stdout, stderr, words)
  const literal = expansionsEscaped(words)
  const parsed = parseGitCommand(literal)
  const answer = parsed.ok && parsed.readOnly ? readOnlyAnswer(literal, exitCode, stdout) : null
  return answer === null
    ? DEFAULT_SEMANTIC(exitCode, stdout, stderr, words)
    : { isError: false, message: answer.text, query: !answer.stopsWrites }
}

/** A search: 0=matches found, 1=no matches, 2+=error. */
const SEARCH_SEMANTIC: CommandSemantic = exitCode => ({
  isError: exitCode >= 2,
  message: exitCode === 1 ? 'No matches found' : undefined,
  query: true,
})

const XARGS_SEARCH_RE = /^xargs\b.*\s(?:[ef]?grep|rg)\s/

/**
 * Command-specific semantics
 */
const COMMAND_SEMANTICS: Map<string, CommandSemantic> = new Map<string, CommandSemantic>([
  ['grep', SEARCH_SEMANTIC],
  ['egrep', SEARCH_SEMANTIC],
  ['fgrep', SEARCH_SEMANTIC],
  ['rg', SEARCH_SEMANTIC],

  // xargs of a search: 123 (BSD 1) when one of its runs matched nothing
  [
    'xargs',
    (exitCode, stdout, stderr, words) =>
      (exitCode === 123 || exitCode === 1) && XARGS_SEARCH_RE.test(words)
        ? SEARCH_SEMANTIC(1, stdout, stderr, words)
        : DEFAULT_SEMANTIC(exitCode, stdout, stderr, words),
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
      partial: exitCode === 1,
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

  // cmp: 0=identical, 1=differ, 2+=error
  [
    'cmp',
    (exitCode, _stdout, _stderr) => ({
      isError: exitCode >= 2,
      message: exitCode === 1 ? 'Files differ' : undefined,
      query: true,
    }),
  ],

  // ls: GNU exits 2 (BSD 1) when an operand cannot be listed. A line it did
  // list beside its `ls:` complaints is a partial answer, whether or not the
  // complaints went to /dev/null; nothing listed stays an error.
  [
    'ls',
    (exitCode, stdout, stderr, words) =>
      (exitCode === 1 || exitCode === 2) && LISTED_LINE_RE.test(stdout)
        ? { isError: false, message: 'Some paths could not be listed', query: true }
        : DEFAULT_SEMANTIC(exitCode, stdout, stderr, words),
  ],

  // command -v/-V NAME: 1=the name is not found. Any other `command` runs
  // the name, so its status is that command's.
  [
    'command',
    (exitCode, stdout, stderr, words) =>
      exitCode === 1 && COMMAND_LOOKUP_RE.test(words)
        ? { isError: false, message: 'Some names were not found', query: true }
        : DEFAULT_SEMANTIC(exitCode, stdout, stderr, words),
  ],

  ['git', GIT_SEMANTIC],
  ['gh', GIT_SEMANTIC],

  // wc, head, tail, cat, etc.: these typically only fail on real errors
  // so we use default semantics
])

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

/** Joins that end a statement, discarding the status before them; a newline arrives as `;`. */
const STATEMENT_ENDS: ReadonlySet<string> = new Set([';', ';;', '&'])

/** Joins that make a pipeline: the shell records a status for each command of it. */
const PIPE_JOINS: ReadonlySet<string> = new Set(['|', '|&'])

/** A reader that stops once it has enough, and closes the pipe on the command before it. */
const QUITTING_READER_RE = /^(?:head\b|(?:[ef]?grep|rg)\b.*\s-\w*[mq]|sed\b.*\dq|awk\b.*\bexit\b)/
/**
 * Python's exit when its last flush meets a pipe its reader already closed
 * (EPIPE), where git and grep die of SIGPIPE: the same cut, not a failure.
 * 21 python or node → head shapes in the 2026-12-13..18 window.
 */
const PYTHON_CLOSED_PIPE_EXIT = 120
/**
 * The same of a program that has an exit of its own for it: curl's for a write
 * that failed, and xargs's for a command killed by a signal (`… | xargs -n1
 * echo | head -1`, measured 2026-12-19). By name, since `docker run` exits 125
 * for its own failures.
 */
const CLOSED_PIPE_EXITS: ReadonlyMap<string, number> = new Map([
  ['curl', 23],
  ['xargs', 125],
])

/** The `do` a loop body's first command comes glued to (`do diff a b`), or alone on its line. */
const LOOP_BODY_RE = /^\s*do(?:\s+|$)/

type ChainedCommand = {
  /** The first word, which the table is keyed by. */
  name: string
  /** The command's words as the tokenizer left them, for a row that reads flags. */
  words: string
  joinedBy: string | null
}

/** The file descriptor of a redirection, which the tokenizer leaves on the word before it. */
const REDIRECTED_FD_RE = /\s\d$/

/** A newline the tokenizer left on the word after an operator, split off. */
const NEWLINE = '\n'

/**
 * The line's tokens without its `#` comments. A newline left at the head of a
 * word comes as a `NEWLINE` of its own.
 */
function commandTokens(command: string): string[] {
  return splitCommandWithOperators(command).flatMap(token => {
    if (token.startsWith('#')) return []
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
 *
 * A loop body's first command comes without its `do`, so `do grep x f; done`
 * is a `grep` and a `done`; a `do` alone on its line or before a `(` starts
 * nothing.
 */
function chainedCommands(command: string): ChainedCommand[] {
  const commands: ChainedCommand[] = []
  const multiline = command.includes('\n')
  let depth = 0
  let pendingJoin: string | null = null
  let afterWord = false
  let expectTarget = false
  const start = (word: string) => {
    commands.push({
      name: extractBaseCommand(word),
      words: word.trim(),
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
      // `make 2>&1` comes as `make 2`, `>&` and `1`.
      const redirected = commands.at(-1)
      if (afterWord && redirected) redirected.words = redirected.words.replace(REDIRECTED_FD_RE, '')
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
      const body = token.replace(LOOP_BODY_RE, '')
      if (body === '') {
        pendingJoin ??= ';'
        afterWord = false
        continue
      }
      start(body)
    }
    afterWord = true
  }
  return commands
}

/**
 * The line's last statement: its commands after the last `;`, `;;`, `&` or
 * newline. The line exits with its status — `make; diff a b` with diff's.
 */
function lastStatement(commands: readonly ChainedCommand[]): readonly ChainedCommand[] {
  let start = commands.length - 1
  while (start > 0 && !STATEMENT_ENDS.has(commands[start]!.joinedBy ?? ';')) start--
  return commands.slice(Math.max(start, 0))
}

/** A statement's last pipeline: its last command and those `|`/`|&` join to it. */
function lastPipeline(statement: readonly ChainedCommand[]): readonly ChainedCommand[] {
  let start = statement.length - 1
  while (start > 0 && PIPE_JOINS.has(statement[start]!.joinedBy ?? '')) start--
  return statement.slice(Math.max(start, 0))
}

/**
 * The pipelines of `statement` whose `statuses` the shell may have recorded,
 * those of the last one that ran. What stands behind it was skipped, an `||`
 * after a success or an `&&` after a failure.
 */
function pipelinesThatFit(
  statement: readonly ChainedCommand[],
  statuses: readonly number[],
): (readonly ChainedCommand[])[] {
  const skipped = statuses.at(-1) === 0 ? '||' : '&&'
  const fitting: (readonly ChainedCommand[])[] = []
  let end = statement.length
  while (end > 0) {
    const pipeline = lastPipeline(statement.slice(0, end))
    if (pipeline.length === statuses.length) fitting.push(pipeline)
    if (pipeline[0]!.joinedBy !== skipped) break
    end -= pipeline.length
  }
  return fitting
}

/** A statement without the `&& echo`/`printf`/`true`/`:` that end it and cannot fail. */
function withoutNeutralTails(statement: readonly ChainedCommand[]): readonly ChainedCommand[] {
  let end = statement.length
  while (
    end > 1 &&
    statement[end - 1]!.joinedBy === '&&' &&
    STATUS_NEUTRAL_TAILS.has(statement[end - 1]!.name)
  ) {
    end--
  }
  return statement.slice(0, end)
}

type Verdict = ReturnType<CommandSemantic>

function verdictOf(command: ChainedCommand, exitCode: number, stdout: string, stderr: string): Verdict {
  const semantic = COMMAND_SEMANTICS.get(command.name) ?? DEFAULT_SEMANTIC
  return semantic(exitCode, stdout, stderr, command.words)
}

/**
 * The exit read by the command whose status the line exits with: the last
 * one of its last statement, with exceptions that were costing answers. A
 * process substitution is part of the command it feeds, and an
 * `echo`/`printf`/`true`/`:` ending a run of `&&` cannot fail, so `diff a b
 * && echo same` exits with diff's status (2026-12-01 census, E1). A statement
 * that is only a `done` exits with the loop body's last statement, nested
 * loops included; `done | sort` is sort's, and `if … fi` is not looked into,
 * since either branch may have exited (2026-12-18 census). When the `&&` run
 * left is longer than one command, it is an answer only if every command in
 * it reads the exit as one — `[ a ] && [ b ] && echo` is; otherwise the last
 * command reads it, as it always has: `cd d && grep x` stays lenient, `make &&
 * diff a b && echo same` does not guess which of the two failed.
 *
 * May get it super wrong - don't depend on this for security.
 */
function readExit(command: string, exitCode: number, stdout: string, stderr: string): Verdict {
  let commands: readonly ChainedCommand[] = chainedCommands(command)
  for (;;) {
    const statement = lastStatement(commands)
    const last = statement[statement.length - 1]
    if (last === undefined) return DEFAULT_SEMANTIC(exitCode, stdout, stderr, '')
    const run = withoutNeutralTails(statement)
    if (run.length === 1 && run[0]!.name === 'done' && statement.length < commands.length) {
      commands = commands.slice(0, commands.length - statement.length)
      continue
    }
    if (run.length === 1) return verdictOf(run[0]!, exitCode, stdout, stderr)
    if (run.every((each, i) => i === 0 || each.joinedBy === '&&')) {
      const verdicts = run.map(each => verdictOf(each, exitCode, stdout, stderr))
      if (verdicts.every(verdict => verdict.query && !verdict.isError)) return verdicts[verdicts.length - 1]!
    }
    return verdictOf(last, exitCode, stdout, stderr)
  }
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
  const result = readExit(command, exitCode, stdout, stderr)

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
 * `stdout` is the raw merged output, which the `ls` and `git` rows read.
 */
export function isQueryAnswer(command: string, exitCode: number, stdout = ''): boolean {
  if (exitCode === 0) return false
  const verdict = readExit(command, exitCode, stdout, '')
  return verdict.query && !verdict.isError
}

/** What closes a group or a loop, or opens a subshell, where a pipeline has one for a command. */
const GROUP_NAMES: ReadonlyMap<string, string> = new Map([
  ['(', '( … )'],
  ['}', '{ … }'],
  ['done', '… done'],
])
const MAX_NAME_CHARS = 80

/**
 * A command without what runs it: `LC_ALL=C grep x` and `timeout 5 grep x` are a
 * `grep`. A `test` that a path or a runner leads to is a script, and its 1 a
 * failure, where the shell's own says "false".
 */
function unwrapped(command: ChainedCommand): ChainedCommand {
  const words = parseBashCommand(command.words).command
  const name = extractBaseCommand(words)
  return { ...command, words, name: name === 'test' ? command.name : name }
}

/** What to call a command: its name and the word after it, two for gh. `bun test`, `make big`, `gh pr checks`. */
function shortName({ name: program, words }: ChainedCommand): string {
  const name = GROUP_NAMES.get(words) ?? words.split(WHITESPACE_RE, program === 'gh' ? 3 : 2).join(' ')
  return name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS)}…` : name
}

/**
 * A non-zero exit behind a pipe. `answer` is a query's (`grep zz f | wc -l`), and
 * `command` names what failed. One with neither may have left a step undone, but
 * there is no failure to tell of.
 */
type HiddenPipeExit = { code: number; answer: boolean; command?: string }

/**
 * What the statuses of a pipeline say of the commands before its last, whose
 * own the verdict already read. A SIGPIPE is the reader having had enough
 * (`yes | head -1`), and so are the exits above in front of a reader that stops.
 * A failure wins over the others, and a query's answer is the least of them.
 */
function exitBehind(
  pipeline: readonly ChainedCommand[],
  statuses: readonly number[],
  stdout: string,
): HiddenPipeExit | undefined {
  const commands = pipeline.map(unwrapped)
  let milder: HiddenPipeExit | undefined
  for (const [i, writer] of commands.slice(0, -1).entries()) {
    const code = statuses[i]!
    if (code === 0 || code === SIGPIPE_EXIT) continue
    const closedOn = code === PYTHON_CLOSED_PIPE_EXIT || code === CLOSED_PIPE_EXITS.get(writer.name)
    if (closedOn && QUITTING_READER_RE.test(commands[i + 1]!.words)) continue
    const verdict = verdictOf(writer, code, stdout, '')
    const answer = verdict.query && !verdict.isError
    if (!answer && !verdict.partial) return { code, answer, command: shortName(writer) }
    if (milder === undefined || (milder.answer && !answer)) milder = { code, answer }
  }
  return milder
}

/**
 * The exit of an earlier command of the last pipeline that ran, which the
 * line's status lost: nothing sets pipefail, so `bun test 2>&1 | grep -E
 * 'pass|fail'` over a red run exits with grep's 0 (census 12-18: 218 piped
 * test runs printed a failure and came back without an error). `pipeStatus` is
 * what the shell recorded for that pipeline (ExecResult), and it is read only
 * when it has a status for each of the `|`/`|&` commands of one pipeline of
 * the last statement — a trailing `&`, a loop or a group leaves another count,
 * and nothing is guessed. `stdout` is the raw merged output, which the `ls` and
 * `git` rows read.
 */
export function hiddenPipeExit(
  command: string,
  pipeStatus: readonly number[] | undefined,
  stdout = '',
): HiddenPipeExit | undefined {
  if (pipeStatus === undefined || pipeStatus.length < 2) return undefined
  const exits = pipelinesThatFit(lastStatement(chainedCommands(command)), pipeStatus)
    .map(pipeline => exitBehind(pipeline, pipeStatus, stdout))
  if (exits.length < 2) return exits[0]
  // Which of them ran is not known, so the worst counts and none is named.
  const worst = exits.find(exit => exit?.answer === false) ?? exits.find(exit => exit !== undefined)
  return worst && { code: worst.code, answer: worst.answer }
}
