import { quote } from 'src/platform/bash/shellQuote.js'

/**
 * Quotes a piped command for `eval` with the stdin redirect on eval itself:
 * `eval '<cmd>' < /dev/null`.
 *
 * eval's stdin is /dev/null, so every command it runs inherits it except the
 * ones reading from a pipe: the first command of each pipeline, and anything
 * in front of it in a chain (`read x && cmd | head`), reads /dev/null instead
 * of the spawn's open stdin, where `rg foo | wc -l` waited for ever. Passing
 * the redirect as an eval ARGUMENT (`quote([cmd, '<', '/dev/null'])`, which
 * escapes the `<`) is what does not work: eval appends it to the string and it
 * lands on the last command of the pipe.
 *
 * The command is sent byte for byte. Until 2026-11-09 it was re-parsed with
 * shell-quote and rebuilt word by word to put `< /dev/null` after the first
 * command, unless it held `$`, a backtick, a loop or a newline. The rebuild
 * quoted every word with shell-quote's quote(), which since 1.12 escapes `~`,
 * `{`, `,` and `}`: `ls ~/.cache | wc -l` and `echo {a,b} | cat` stopped
 * expanding (54 visible failures since 07-14, census-2026-11-09).
 */
export function rearrangePipeCommand(command: string): string {
  return singleQuoteForEval(command) + ' < /dev/null'
}

/**
 * Single-quote a string for use as an eval argument. Escapes embedded single
 * quotes via '"'"' (close-sq, literal-sq-in-dq, reopen-sq). Used instead of
 * shell-quote's quote() which switches to double-quote mode when the input
 * contains single quotes and then escapes ! -> \!, corrupting jq/awk filters
 * like `select(.x != .y)` into `select(.x \!= .y)`.
 */
function singleQuoteForEval(s: string): string {
  return "'" + s.replace(/'/g, `'"'"'`) + "'"
}

/** The status of a command its pipe's reader stopped reading: SIGPIPE, 128 + 13. */
export const SIGPIPE_EXIT = 141

/** A heredoc and its delimiter word: `<<EOF`, `<<-'EOF'`, `<<"EOF"`, `<<\EOF`; not a `<<<` here-string. */
const HEREDOC_RE = /(?<!<)<<(?!<)(-?)\s*(?:(['"]?)(\w+)\2|\\(\w+))/g
const LEADING_TABS_RE = /^\t+/
/** An operator that continues the command on the next line. */
const DANGLING_OPERATOR_RE = /(?:&&|\|\|?|\|&)\s*$/
const TRAILING_BACKSLASHES_RE = /\\+$/
const PIPE_STATUS_RE = /^\d+(?: \d+)*$/

/** Whether every heredoc has a line of its own that closes it (`<<-` may indent it with tabs). */
function heredocsClosed(command: string): boolean {
  const lines = command.split('\n')
  for (const match of command.matchAll(HEREDOC_RE)) {
    const word = match[3] ?? match[4]
    const indented = match[1] === '-'
    if (!lines.some(line => (indented ? line.replace(LEADING_TABS_RE, '') : line) === word)) return false
  }
  return true
}

/**
 * The text the bash provider appends to a piped command, after a newline and
 * inside its eval, to write the status of every command of the pipeline the
 * command ended with, first to last, to `shellFilePath` (the path as the shell
 * spells it, POSIX on Windows too). Nothing sets pipefail, so the command
 * exits with its LAST command's status, and `bun test 2>&1 | grep -E
 * 'pass|fail'` over a red run exited 0 (census 12-18: 94% of the test runs
 * through Bash are piped). Shell.ts reads the file (parsePipeStatus).
 *
 * Inside the eval because the eval resets PIPESTATUS; appended to the text,
 * not passed as an argument, so a heredoc on the last line still closes.
 * Bash fills PIPESTATUS and zsh `pipestatus`, and the `-` defaults survive
 * `set -u`. `(exit $__cs)` leaves the eval with the command's own status, so
 * the wrapper's `&& pwd -P` runs exactly as it did, and the group's
 * `2>/dev/null` keeps a failed write (a full /tmp) and an xtrace out of the
 * output.
 *
 * Null — the command goes to the shell byte for byte, as before — when there
 * is no pipe, or when text after it would change what the command means: an
 * operator or a backslash at the end continues the line into it, and a
 * heredoc that never closes would take it as a line of its body.
 */
export function pipeStatusCapture(command: string, shellFilePath: string): string | null {
  if (!command.includes('|') || DANGLING_OPERATOR_RE.test(command)) return null
  const backslashes = TRAILING_BACKSLASHES_RE.exec(command)
  if (backslashes !== null && backslashes[0].length % 2 === 1) return null
  if (!heredocsClosed(command)) return null
  return `\n{ __cps="\${PIPESTATUS[*]-}\${pipestatus[*]-}" __cs=$?; printf %s "$__cps" >| ${quote([shellFilePath])} || :; (exit $__cs); } 2>/dev/null`
}

/**
 * The statuses the capture wrote, when they agree with the shell's exit
 * `code`: the last one is the pipeline's own. Anything else is not this
 * run's — a pipefail run, a file left by another command with the same id —
 * and is dropped, as is text that is not a list of numbers.
 */
export function parsePipeStatus(text: string, code: number): number[] | undefined {
  const trimmed = text.trim()
  if (!PIPE_STATUS_RE.test(trimmed)) return undefined
  const statuses = trimmed.split(' ').map(Number)
  return statuses[statuses.length - 1] === code ? statuses : undefined
}
