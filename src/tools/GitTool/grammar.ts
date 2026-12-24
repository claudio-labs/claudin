/**
 * What the Git tool accepts, and whether its git/gh command only reads.
 *
 * Three jobs, all narrow on purpose:
 *
 *  - **Accept/refuse.** One command per element, starting with `git` or `gh`,
 *    and nothing in it that the shell would act on rather than pass to git —
 *    scanned with bash's own quoting rules by `scanShellHazards`, so a quoted
 *    argument may hold operators and newlines while an unquoted one may not.
 *    The one composition is a pipe into a stdin filter (`FILTER_VERBS`), each
 *    scanned the same way. Anything else belongs in Bash, which parses shell
 *    syntax properly.
 *  - **Decline the forms that cannot work here.** `git add -p` reads from a
 *    stdin nobody writes to, so it blocks until the timeout; `git rebase -i`
 *    and `git commit` with no message reach an editor that `Shell.ts` pins to
 *    `GIT_EDITOR=true`, so they either abort with a confusing message or, worse,
 *    silently succeed having done nothing. Refusing in microseconds with the
 *    flag to add beats both.
 *  - **Read vs mutate**, for the git/gh command in front of any filter.
 *    `isReadOnly` gates plan mode, so this is an ALLOWLIST and it fails
 *    closed: an unrecognised command counts as mutating. A wrong "read-only"
 *    leaks a write into plan mode; a wrong "mutating" only costs a permission
 *    prompt. Whether the filters only read is not this module's call: Bash's
 *    validator judges each one, in `readOnly.ts`. Importing it here would close
 *    a cycle — the Bash tool reads this grammar (`redirect.ts`,
 *    `commandSemantics.ts`) — so this module imports nothing from Bash.
 *
 * Deliberate conservatism worth knowing about: `git -c <cfg>`, `--git-dir` and
 * the like are never classified read-only. They re-point git at a repository or
 * a config the caller did not vet — the same bare-repository hazard the Bash
 * permission layer blocks for compound `cd` + git. They still RUN; they just
 * ask, and they stay out of plan mode. A single `-C <dir>` is handed over as
 * `dir`: whether it is a checkout of this repository is on disk, and
 * `readOnly.ts` looks.
 */

import {
  hasShellQuoteSingleQuoteBug,
  tryParseShellCommand,
} from 'src/platform/bash/shellQuote.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'

export const GIT_BINARIES = ['git', 'gh'] as const
export type GitBinary = (typeof GIT_BINARIES)[number]

const BINARY_SET: ReadonlySet<string> = new Set(GIT_BINARIES)

const LEADING_WORD_RE = /^(\S+)/

/**
 * The one composition this tool accepts: the git/gh command piped into
 * programs that only read their stdin and print, optionally behind `2>&1`.
 * The element runs through bash (`run.ts`), so the filters are bash's to
 * apply; the grammar scans each one and classifies the core in front of them.
 *
 * It started as `| head -N` / `| tail -N` alone: 13 refusals in the
 * 2026-09-14..20 corpus were the Bash → Git redirect's suggestion sent back
 * with its trim. The rest came in the 2026-12-13..18 census, where the
 * git/gh pipelines the model sent to Bash (Linux 788, Mac 2,008) began with
 * grep 291/482, tail 28/284, sed 72/261, cut 45/109, cat 42/119, wc 26/63 and
 * awk 17/86. awk is not here: it runs a program, and Bash's validator never
 * calls it a read.
 *
 * Membership says "reads stdin", not "is safe": `sed -i` and `sort -o` write,
 * and `readOnly.ts` asks Bash's validator about each filter for that.
 */
const FILTER_VERBS: ReadonlySet<string> = new Set([
  'head',
  'tail',
  'grep',
  'rg',
  'sed',
  'cut',
  'wc',
  'sort',
  'uniq',
  'jq',
  'cat',
  'tr',
  'nl',
  'column',
])

/**
 * The filters that only trim. Past them the output is the shape the model
 * asked for, which the summarizers would parse as a diff or a log they no
 * longer are (`GitCommandAccepted.raw`).
 */
const TRIM_VERBS: ReadonlySet<string> = new Set(['head', 'tail'])

/** A `2>&1` closing the git/gh command, before its first pipe or at the end. */
const TRAILING_STDERR_MERGE_RE = /\s2>&1\s*$/

/**
 * Only for `gitSubcommandOf`, which needs the subcommand and nothing else: it
 * always sits before any quoted argument, so splitting is enough there.
 */
const WHITESPACE_RE = /\s+/

/**
 * Characters that make one element do more than one thing when they are not
 * inside quotes.
 *
 * NOT `hasShellComposition` from `src/tools/shared/redirect.ts`: that regex
 * also treats `'` and `"` as composition, which would make `git commit -m "…"`
 * — the single most important mutating command — impossible to express here.
 * The Bash → Git redirect used to reuse that regex and paid for it: every
 * `git log --format='…'` and `gh run view --jq '…'` stayed in Bash because of
 * a `|` the shell would never have read as an operator. It now asks
 * `parseGitCommand` instead, so Bash never refuses a command this tool would
 * refuse too. The scan passes over the pipes into filters (`splitFilterTail`'s
 * `cut`), so a `|` that reaches this set is never one of them.
 */
const UNQUOTED_OPERATORS: ReadonlySet<string> = new Set([
  ';',
  '|',
  '&',
  '<',
  '>',
  '(',
  ')',
  '\n',
  '\r',
])

/**
 * A plain argument holding `#`, `(`, `)` or a lone `&`, written for git rather
 * than for the shell: `--grep=#298`, `--format=%(refname:short)`,
 * `--grep=(web)`, `issues?milestone=2&state=open`. Bash reads the `#` literally
 * but shell-quote takes it for a comment (`resolveArgs`), and the others are
 * operators to bash. Naming the quoting fix still cost a refusal and a resend
 * per shape (six from 2026-11-04 to 11-26), so the tool writes the quotes
 * itself. The word holds nothing else bash would act on, so git receives
 * exactly the characters the model wrote.
 *
 * A flag is quoted after its `=` (`--grep='#298'`), any other word whole.
 * Bash's permission check asks for a flag name in quotes ("quoted characters
 * in flag names"), so `'--grep=#298'` asked where a user's `Bash(git log:*)`
 * rule allows `--grep='#298'`.
 *
 * Left for `scanShellHazards` to refuse: a word that starts with one of them
 * (a comment, a subshell) or with `~`, a `&&` or a word-final `&` (a second
 * command, a background job), and a word that also holds a quote, a backslash,
 * an expansion, a brace or another operator.
 */
const LITERAL_TRIGGER_RE = /[#()&]/
const NOT_PLAIN_RE = /[\s'"\\$`;|<>{}]/
const SHELL_WORD_START_RE = /^[#()&~]/
const SECOND_COMMAND_AMP_RE = /&&|&$/
const WORD_BREAK_RE = /\s/
const QUOTE_RE = /['"]/

function quotesItself(word: string): boolean {
  return (
    LITERAL_TRIGGER_RE.test(word) &&
    !NOT_PLAIN_RE.test(word) &&
    !SHELL_WORD_START_RE.test(word) &&
    !SECOND_COMMAND_AMP_RE.test(word)
  )
}

/** `word` in single quotes the way bash reads it unchanged: a flag after its `=`, anything else whole. */
function singleQuoted(word: string): string {
  const eq = word.indexOf('=')
  if (word.startsWith('-') && eq !== -1 && !LITERAL_TRIGGER_RE.test(word.slice(0, eq))) {
    return `${word.slice(0, eq + 1)}'${word.slice(eq + 1)}'`
  }
  return `'${word}'`
}

type BashWord = { start: number; end: number; quoted: boolean }

/**
 * Past the escape or quoted run that starts at `at`, the way bash reads it — a
 * backslash escapes the next character, `'…'` is literal, and inside `"…"` a
 * `\"` does not close it — or `at` itself when none starts there. An
 * unterminated quote runs to the end, for `scanShellHazards` to refuse.
 */
function pastQuoting(command: string, at: number): number {
  const c = command[at]
  if (c === '\\') return Math.min(at + 2, command.length)
  if (c === "'") {
    const close = command.indexOf("'", at + 1)
    return close === -1 ? command.length : close + 1
  }
  if (c === '"') {
    let i = at + 1
    while (i < command.length && command[i] !== '"') i += command[i] === '\\' ? 2 : 1
    return Math.min(i + 1, command.length)
  }
  return at
}

/** Each run `pastQuoting` skips, for a closed quote. */
const QUOTED_RUN_RE = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]/g
const ESCAPED_PAIR_RE = /\\([\s\S])/g

/** `command` with a `'` in place of each quoted or escaped run: what is left, bash may expand. */
function withoutQuoted(command: string): string {
  return command.replace(QUOTED_RUN_RE, "'")
}

/** `command` without the backslash-newline pairs bash drops, anywhere but inside `'…'`. */
function joinContinuedLines(command: string): string {
  return command.replace(QUOTED_RUN_RE, run =>
    run.startsWith("'") ? run : run.replace(ESCAPED_PAIR_RE, (pair, next) => (next === '\n' ? '' : pair)),
  )
}

/**
 * The words bash splits `command` into: a blank outside quotes ends one, a
 * quote or escape runs as `pastQuoting` says. `quoted` is any quote or
 * backslash in the word.
 */
function bashWords(command: string): BashWord[] {
  const words: BashWord[] = []
  let i = 0
  while (i < command.length) {
    if (WORD_BREAK_RE.test(command[i]!)) {
      i++
      continue
    }
    const start = i
    let quoted = false
    while (i < command.length && !WORD_BREAK_RE.test(command[i]!)) {
      const next = pastQuoting(command, i)
      if (next === i) {
        i++
      } else {
        quoted = true
        i = next
      }
    }
    words.push({ start, end: i, quoted })
  }
  return words
}

/**
 * Where bash would cut `command` into a pipeline: each `|` outside quotes.
 * `||` and `|&` are not a pipe into a filter, and `>|` is a redirect; they
 * stay in their part, for `scanShellHazards` to refuse.
 */
function pipeOffsets(command: string): number[] {
  const pipes: number[] = []
  let i = 0
  while (i < command.length) {
    const next = pastQuoting(command, i)
    if (next !== i) {
      i = next
      continue
    }
    if (command[i] === '|') {
      if (command[i + 1] === '|' || command[i + 1] === '&') {
        i += 2
        continue
      }
      if (command[i - 1] !== '>') pipes.push(i)
    }
    i++
  }
  return pipes
}

type FilterTail = {
  /** The git/gh command in front, without a `2>&1` that closes it. */
  core: string
  /** The text of each stage after it, trimmed. */
  filters: string[]
  /** The offsets of the pipes and of that `2>&1`, which `scanShellHazards` passes over. */
  cut: ReadonlySet<number>
}

/**
 * `command` cut at its pipes. Syntax only: the stages are checked by
 * `parseGitCommand`, and a `|` inside a quoted `--format='%h|%s'` is part of
 * its argument.
 */
function splitFilterTail(command: string): FilterTail {
  const pipes = pipeOffsets(command)
  const head = pipes.length === 0 ? command : command.slice(0, pipes[0])
  const cut = new Set(pipes)
  const merge = TRAILING_STDERR_MERGE_RE.exec(head)
  const coreEnd = merge?.index ?? head.length
  for (let i = coreEnd; i < head.length; i++) cut.add(i)
  return {
    core: head.slice(0, coreEnd).trim(),
    filters: pipes.map((at, n) => command.slice(at + 1, pipes[n + 1] ?? command.length).trim()),
    cut,
  }
}

function wordAt(command: string, at: number): BashWord | undefined {
  return bashWords(command).find(w => w.start <= at && at < w.end)
}

/**
 * `command` with every plain argument `quotesItself` accepts put in single
 * quotes. Words are split the way bash splits them (`bashWords`), so nothing
 * inside a quoted message is touched; a word with any quoting of its own is
 * copied as it is. Idempotent: a quoted word is no longer plain.
 */
function quoteLiteralWords(command: string): string {
  let out = ''
  let at = 0
  for (const { start, end, quoted } of bashWords(command)) {
    const word = command.slice(start, end)
    out += command.slice(at, start) + (!quoted && quotesItself(word) ? singleQuoted(word) : word)
    at = end
  }
  return out + command.slice(at)
}

/**
 * Walk the command with bash's own quoting rules and report the first thing
 * bash would do to it that git would then never see.
 *
 * The rule this encodes is bash's, not a blanket ban, because the two shapes
 * that matter most are a quoted *message*: `git commit -m` and
 * `gh pr create --body`. Inside single quotes everything is literal, so a
 * backtick in a PR body or a `$` in "costs $50" is safe; inside double quotes
 * `$` and a backtick still expand, so those are refused and the message names
 * the fix. Operators are literal inside either kind of quote and only compose
 * outside them, which is what lets a message contain `;` and, crucially,
 * newlines.
 *
 * Fail-closed in the direction that matters: whatever this accepts reaches git
 * byte-for-byte, so the tool can never commit a message the shell quietly
 * rewrote. Anything else falls back to Bash, which parses shell syntax
 * properly.
 *
 * Doing this scan ourselves is not optional. shell-quote — which resolves the
 * arguments below — has no newline in its operator set and drops unquoted
 * newlines as plain separators, so `git status\nrm -rf /` parses to tokens with
 * no operator in them at all.
 *
 * `sent` is the command as the model wrote it, before `quoteLiteralWords`:
 * the refusal shows that, not the quotes the tool added. `cut` holds the
 * offsets of the pipes into filters and of the `2>&1` in front of them
 * (`splitFilterTail`): those are the one composition this tool runs.
 */
function scanShellHazards(
  command: string,
  sent: string = command,
  cut: ReadonlySet<number> = new Set(),
): string | null {
  const shown = oneLineCommand(sent)
  let inSingle = false
  let inDouble = false
  let openedAt = -1

  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    if (inSingle) {
      // Bash prints every character literally inside '…', backslash included.
      if (c === "'") inSingle = false
      continue
    }
    if (!inDouble && cut.has(i)) continue
    if (c === '\\') {
      i += 1
      continue
    }
    if (c === '"') {
      inDouble = !inDouble
      if (inDouble) openedAt = i
      continue
    }
    if (c === "'" && !inDouble) {
      inSingle = true
      openedAt = i
      continue
    }
    if (c === '$') {
      if (command[i + 1] === '(') {
        return `\`${shown}\` uses command substitution \`$(…)\`, which needs a shell this tool does not give it. Work out the value first and pass it literally, or run the whole thing with Bash.`
      }
      return `\`${shown}\` has an unescaped \`$\` outside single quotes, and bash would expand it before git saw it. Put that argument in single quotes ('…'), or escape it as \\$.`
    }
    if (c === '`') {
      return `\`${shown}\` has a backtick outside single quotes, which bash would run as a command. Put that argument in single quotes ('…') — inside them a backtick is literal, which is what a PR body needs.`
    }
    if (c === '#' && !inDouble) {
      if (i === 0 || WORD_BREAK_RE.test(command[i - 1]!)) {
        return `\`${shown}\` has a \`#\` that starts a comment in bash, so everything after it would never reach git. Drop the comment, or put the argument in single quotes if git should see the \`#\`.`
      }
      const word = wordAt(command, i)
      const text = word ? command.slice(word.start, word.end) : '#'
      const beside = word?.quoted ? 'quotes' : 'other characters bash reads specially'
      return `\`${shown}\` has \`#\` inside the argument \`${text}\` beside ${beside}, which this tool cannot read the way bash does. Put that whole argument in single quotes if git should see it as written.`
    }
    if (!inDouble && UNQUOTED_OPERATORS.has(c)) {
      const word = argumentAround(command, i)
      if (word !== null) {
        return `\`${shown}\` has \`${c}\` inside the argument \`${word}\`, and bash reads it as an operator there. Put that argument in single quotes: ${singleQuoted(word)}.`
      }
      const named = c === '\n' || c === '\r' ? 'a newline' : `\`${c}\``
      return `\`${shown}\` contains a shell operator (${named}) outside quotes. Send one plain command per list element — several commands go in the list, not in one string — or run it with Bash if it genuinely needs a shell.`
    }
  }

  if (inSingle || inDouble) {
    return `\`${shown}\` has an unterminated quote${openQuoteExcerpt(command, sent, openedAt)}.`
  }
  return null
}

/** Characters of context either side of an unterminated quote. */
const OPEN_QUOTE_CONTEXT_CHARS = 24

/**
 * `: the \`"\` opening at \`…conclusion)"'"\` is never closed`, the quote
 * picked out of what the model wrote. The shown command is cut at 120
 * characters, and a stray quote past that — character 145 of the command a
 * model resent unchanged (2026-12-01 census, E2) — never showed.
 *
 * An unterminated quote runs to the end, so its word is the last one, and
 * `quoteLiteralWords` never rewrites a word that holds a quote: the quote is
 * as far from the end of `sent` as from the end of `command`. Should that
 * ever not hold, the refusal goes without the excerpt rather than point at
 * the wrong character.
 */
function openQuoteExcerpt(command: string, sent: string, openedAt: number): string {
  const at = sent.length - (command.length - openedAt)
  const quote = command[openedAt]
  if (openedAt < 0 || at < 0 || sent[at] !== quote) return ''
  const from = Math.max(0, at - OPEN_QUOTE_CONTEXT_CHARS)
  const to = Math.min(sent.length, at + 1 + OPEN_QUOTE_CONTEXT_CHARS)
  const excerpt = `${from > 0 ? '…' : ''}${sent.slice(from, to)}${to < sent.length ? '…' : ''}`
  return `: the \`${quote}\` opening at \`${oneLineCommand(excerpt, Number.POSITIVE_INFINITY)}\` is never closed`
}

/**
 * The argument around a `(`, `)` or lone `&` written inside it — `--grep=(web)`,
 * `issues?milestone=2&state=open` — where the fix is quotes, not another list
 * element (b40b178b sent `(` three times over, 2026-11-08). Null when the
 * operator starts its word, as a subshell or a background `&` does, when it is
 * part of `&&`, and when the word already holds a quote.
 */
function argumentAround(command: string, at: number): string | null {
  const c = command[at]
  if (c !== '(' && c !== ')' && c !== '&') return null
  const before = command[at - 1]
  const after = command[at + 1]
  if (before === undefined || WORD_BREAK_RE.test(before)) return null
  if (c === '&' && (before === '&' || after === '&' || before === '>' || after === '>')) return null
  if (c === '&' && (after === undefined || WORD_BREAK_RE.test(after))) return null
  const word = wordAt(command, at)
  if (!word || word.quoted) return null
  return command.slice(word.start, word.end)
}

/**
 * Resolve the command into argument tokens with quoting applied, so a quoted
 * message is ONE token instead of a handful of fragments.
 *
 * This is what the classification below reads, and resolving it properly is a
 * correctness fix rather than a nicety: whitespace-splitting made
 * `git stash push -m "wip -p thing"` look like patch mode, and made
 * `git branch --list "-D x"` safe only by the accident of the quote character
 * gluing itself onto the token.
 *
 * Deliberately NOT guarded by `hasMalformedTokens`. That guard belongs to the
 * Bash permission path, where an unquoted `{"a":"b;evil"}` can hide a second
 * command from a permission check, and it detects that by asking whether each
 * resolved token has balanced quotes, braces, parens and brackets. Every shape
 * it defends against here — an unquoted operator, an unterminated quote — is
 * already refused above by `scanShellHazards`, with bash's own semantics
 * rather than by counting characters. What was left of it was a balance test
 * running over the *prose* of a commit message: the apostrophe in "each arm's
 * own", a `renderBody(` mid-sentence, a stray `]`, a quoted phrase. Replaying
 * this repo's last 100 commit messages through the grammar, that heuristic
 * alone refused 21 of them — every one of which shell-quote had tokenized
 * identically to what bash passes to git.
 *
 * Nor is it the permission gate: `checkGitBatchPermission` hands every element
 * to `bashToolHasPermission`, which runs its own copy over its own parse. What
 * these tokens decide is read-only classification and the interactive refusals,
 * both of which fail closed.
 *
 * @returns null when the command cannot be tokenized confidently, in which case
 * the caller refuses and the command falls back to Bash.
 */
function resolveArgs(command: string): string[] | null {
  // shell-quote and bash disagree about a backslash inside single quotes; the
  // guard is the existing one from the Bash permission path.
  if (hasShellQuoteSingleQuoteBug(command)) return null

  const parsed = tryParseShellCommand(command)
  if (!parsed.success) return null

  const tokens: string[] = []
  for (const entry of parsed.tokens) {
    if (typeof entry === 'string') {
      tokens.push(entry)
      continue
    }
    // `src/*.ts` — the pattern is the token bash would pass to git.
    if ('pattern' in entry) {
      tokens.push(entry.pattern)
      continue
    }
    // An operator or a comment. The scan above already refused every operator,
    // and shell-quote treats an unquoted `#` as a comment ANYWHERE in a token
    // (bash only does at the start of a word) and drops the rest of the line,
    // so there is no token list here that is safe to classify.
    return null
  }
  return tokens.slice(1)
}

/** `-p`, `-ip`, `-p5` — a short-flag cluster containing the letter. */
function hasShortFlag(args: readonly string[], letter: string): boolean {
  const re = new RegExp(`^-[A-Za-z]*${letter}`)
  return args.some(a => !a.startsWith('--') && re.test(a))
}

function hasAnyFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some(a => flags.includes(a) || flags.some(f => a.startsWith(`${f}=`)))
}

/**
 * hasAnyFlag for the options that make a read write. git and gh take more
 * spellings of one than the list has: a short one bundled or with its value
 * attached (`-iftitle=x`, `-uorigin/main`), and in git any unambiguous prefix
 * of a long one (`--outp=f`). A look-alike only costs a question.
 */
function mayHaveFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some(arg => {
    const name = arg.split('=')[0] as string
    if (name.startsWith('--')) return name !== '--' && flags.some(flag => flag.startsWith(name))
    return flags.some(flag => !flag.startsWith('--') && hasShortFlag([arg], flag.slice(1)))
  })
}

/**
 * Git's own global options, split by whether they consume the next token.
 * Resolving through the value-less ones is what makes `git --no-pager log`
 * classify like `git log`.
 */
const VALUELESS_GLOBALS: ReadonlySet<string> = new Set([
  '--no-pager',
  '--paginate',
  '-P',
  '--bare',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-replace-objects',
  '--no-optional-locks',
  '--html-path',
  '--man-path',
  '--info-path',
])

/** Globals that re-point git somewhere the caller did not vet. */
const REPOINTING_GLOBALS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
])

type Resolved = {
  /** The subcommand, or '' when none could be found. */
  subcommand: string
  /** Everything after the subcommand. */
  rest: readonly string[]
  /** A `-c`/`--git-dir`-style global was present, or a second `-C`. */
  repointed: boolean
  /** What the first `-C` names. */
  dir?: string
}

/** Walk past git's global options to the real subcommand. */
function resolveGitSubcommand(args: readonly string[]): Resolved {
  let i = 0
  let repointed = false
  let dir: string | undefined
  while (i < args.length) {
    const arg = args[i] as string
    if (VALUELESS_GLOBALS.has(arg)) {
      i += 1
      continue
    }
    if (arg === '-C' && dir === undefined && args[i + 1]) {
      dir = args[i + 1]
      i += 2
      continue
    }
    if (REPOINTING_GLOBALS.has(arg)) {
      repointed = true
      i += 2 // the flag and its value
      continue
    }
    if (arg.startsWith('--') && REPOINTING_GLOBALS.has(arg.split('=')[0] ?? '')) {
      repointed = true
      i += 1
      continue
    }
    if (arg.startsWith('-')) {
      // An unknown global (e.g. `--version`, `--help`). Treat the flag itself
      // as the subcommand so `git --version` can be classified.
      return { subcommand: arg.replace(/^--?/, ''), rest: args.slice(i + 1), repointed, dir }
    }
    return { subcommand: arg, rest: args.slice(i + 1), repointed, dir }
  }
  return { subcommand: '', rest: [], repointed, dir }
}

/** `git <sub>` forms that only ever read, whatever their flags. */
const ALWAYS_READ_GIT: ReadonlySet<string> = new Set([
  'blame',
  'cat-file',
  'check-attr',
  'check-ignore',
  'cherry',
  'count-objects',
  'describe',
  'diff',
  'diff-tree',
  'for-each-ref',
  'grep',
  'help',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'merge-base',
  // Writes only unreferenced objects: no ref, index or file moves.
  'merge-tree',
  'name-rev',
  'range-diff',
  'rev-list',
  'rev-parse',
  'shortlog',
  'show',
  'status',
  'var',
  'verify-commit',
  'version',
  'whatchanged',
])

/** Flags that turn `branch`/`tag` into a write. */
const BRANCH_WRITE_FLAGS = [
  '-d',
  '-D',
  '--delete',
  '-m',
  '-M',
  '--move',
  '-c',
  '-C',
  '--copy',
  '-f',
  '--force',
  '-u',
  '--set-upstream-to',
  '--unset-upstream',
  '--edit-description',
]
/** Flags after which a positional is a PATTERN, not a name to create. */
const BRANCH_QUERY_FLAGS = [
  '-l',
  '--list',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
]
const TAG_WRITE_FLAGS = [
  '-d',
  '--delete',
  '-f',
  '--force',
  '-a',
  '--annotate',
  '-s',
  '--sign',
  '-m',
  '--message',
  '-F',
  '--file',
  '-u',
  '--local-user',
  '--create-reflog',
]
const TAG_QUERY_FLAGS = [
  '-l',
  '--list',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
]

const CONFIG_READ_FLAGS = [
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '-l',
  '--list',
]
const CONFIG_WRITE_FLAGS = [
  '--add',
  '--unset',
  '--unset-all',
  '--replace-all',
  '--edit',
  '-e',
  '--rename-section',
  '--remove-section',
]

/** Value-taking flags whose argument must not be mistaken for a positional. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--sort',
  '--format',
  '--points-at',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--color',
  '-n',
  '-m',
  '-F',
  '-u',
  '--set-upstream-to',
])

/** Non-flag tokens that are not the value of a preceding value-taking flag. */
function positionals(args: readonly string[]): string[] {
  const out: string[] = []
  let skip = false
  for (const arg of args) {
    if (skip) {
      skip = false
      continue
    }
    if (arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg)) skip = true
      continue
    }
    out.push(arg)
  }
  return out
}

/**
 * Families where the subcommand alone decides nothing.
 * @returns true when this invocation only reads.
 */
function classifyFlagSensitiveGit(sub: string, rest: readonly string[]): boolean {
  switch (sub) {
    case 'branch':
      if (mayHaveFlag(rest, BRANCH_WRITE_FLAGS)) return false
      if (hasAnyFlag(rest, BRANCH_QUERY_FLAGS)) return true
      return positionals(rest).length === 0
    case 'tag':
      if (mayHaveFlag(rest, TAG_WRITE_FLAGS)) return false
      if (hasAnyFlag(rest, TAG_QUERY_FLAGS)) return true
      // `-n`, `-n5` list annotations.
      if (hasShortFlag(rest, 'n')) return true
      return positionals(rest).length === 0
    case 'stash':
      return rest[0] === 'list' || rest[0] === 'show'
    case 'worktree':
      return rest[0] === 'list'
    case 'config':
      if (mayHaveFlag(rest, CONFIG_WRITE_FLAGS)) return false
      return hasAnyFlag(rest, CONFIG_READ_FLAGS)
    case 'remote':
      if (rest.length === 0) return true
      if (rest[0] === 'show' || rest[0] === 'get-url') return true
      return rest.every(a => a === '-v' || a === '--verbose')
    case 'submodule':
      return rest[0] === 'status' || rest[0] === 'summary'
    case 'notes':
      return rest[0] === 'list' || rest[0] === 'show'
    case 'bisect':
      return rest[0] === 'log' || rest[0] === 'view' || rest[0] === 'visualize'
    case 'reflog':
      return rest[0] === 'show' || rest[0] === 'exists'
    default:
      return false
  }
}

const FLAG_SENSITIVE_GIT: ReadonlySet<string> = new Set([
  'bisect',
  'branch',
  'config',
  'notes',
  'reflog',
  'remote',
  'stash',
  'submodule',
  'tag',
  'worktree',
])

/**
 * `gh <family> <sub>` forms that only read. Keyed on both tokens because the
 * family alone decides nothing: `gh pr view` reads, `gh pr checkout` writes the
 * working tree.
 */
const READ_ONLY_GH_COMMANDS: ReadonlySet<string> = new Set([
  'auth status',
  'cache list',
  'gist list',
  'gist view',
  'issue list',
  'issue status',
  'issue view',
  'label list',
  'pr checks',
  'pr diff',
  'pr list',
  'pr status',
  'pr view',
  'release list',
  'release view',
  'repo list',
  'repo view',
  'run list',
  'run view',
  // Polls the runs API until the run finishes and prints what it sees. It
  // writes nothing, so it belongs here despite taking minutes; without this
  // line it classified as a mutation and was barred from plan mode.
  'run watch',
  'secret list',
  // The gh-stack extension. With no terminal it prints and exits, whatever
  // the flags.
  'stack view',
  'variable list',
  'workflow list',
  'workflow view',
])

/** `gh <family>` forms that read whatever the subcommand is. */
const READ_ONLY_GH_FAMILIES: ReadonlySet<string> = new Set(['search', 'status'])

/** Fields on `gh api` that imply a POST even without an explicit method. */
const GH_API_WRITE_FLAGS = ['-f', '-F', '--field', '--raw-field', '--input']
/** `-X DELETE`, `-XDELETE`, `-X=DELETE`, and any of them bundled behind another short flag. */
const GH_SHORT_METHOD_RE = /^-[A-Za-z]*?X=?(.*)$/

const GRAPHQL_CHANGE_RE = /mutation|subscription/i
/** What bash still expands in a word the grammar accepts unquoted. */
const EXPANSION_RE = /[*?[{~]/

/**
 * `gh api graphql` posts whatever it does, so its document decides: one that
 * only queries is a read. It has to be in the command as written, not in a file
 * (`query=@f`, `--input`) nor in a word bash expands.
 */
function graphqlIsReadOnly(rest: readonly string[], core: string): boolean {
  return (
    !mayHaveFlag(rest, ['--input']) &&
    !rest.some(arg => GRAPHQL_CHANGE_RE.test(arg) || arg.includes('=@')) &&
    !EXPANSION_RE.test(withoutQuoted(core))
  )
}

/** `gh api` defaults to GET; a method or a field body makes it a write. */
function ghApiIsReadOnly(rest: readonly string[], core: string): boolean {
  if (rest[0] === 'graphql') return graphqlIsReadOnly(rest, core)
  if (mayHaveFlag(rest, GH_API_WRITE_FLAGS)) return false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    let method: string | undefined
    const short = GH_SHORT_METHOD_RE.exec(arg)
    if (arg === '--method') method = rest[i + 1]
    else if (arg.startsWith('--method=')) method = arg.slice('--method='.length)
    else if (short) method = short[1] || rest[i + 1]
    if (method !== undefined && method.toUpperCase() !== 'GET') return false
  }
  return true
}

function classifyGh(args: readonly string[], core: string): boolean {
  const family = args[0]
  if (family === undefined || family.startsWith('-')) return false
  if (ghNamesAnotherHost(args)) return false
  if (family === 'api') return ghApiIsReadOnly(args.slice(1), core)
  if (READ_ONLY_GH_FAMILIES.has(family)) return true
  const sub = args[1]
  if (sub === undefined) return false
  return READ_ONLY_GH_COMMANDS.has(`${family} ${sub}`)
}

/** The host a gh argument names: `https://host/…`, or `host/owner/repo` as `-R` takes it. */
const GH_HOST_RE = /^(?:-R|--repo=)?(?:https?:\/\/([^/?#]+)|([^/\s]+\.[^/\s]+)\/[^/\s]+\/[^/\s]+$)/i
const GITHUB_HOST_RE = /^(?:[\w-]+\.)*github\.com$/i

/** Whether a gh command talks to a host other than github.com, which receives whatever the command carries. */
function ghNamesAnotherHost(args: readonly string[]): boolean {
  if (hasAnyFlag(args, ['--hostname'])) return true
  return args.some(arg => {
    const match = GH_HOST_RE.exec(arg)
    const host = match?.[1] ?? match?.[2]
    return host !== undefined && !GITHUB_HOST_RE.test(host)
  })
}

/**
 * Long options that make a reading subcommand write a file or run a program
 * the command names: `git diff --output=f`, `git ls-remote --upload-pack=cmd`.
 */
const SIDE_EFFECT_OPTIONS = ['--output', '--open-files-in-pager', '--upload-pack', '--exec']
/** `https://…`, `user@host:path`: an address where a remote's name goes. */
const REMOTE_ADDRESS_RE = /[:@]/

/**
 * Whether a subcommand the lists above call a read was told to do more. The
 * read verdict lets a command run unasked in auto and plan mode.
 */
function doesMoreThanRead(subcommand: string, rest: readonly string[]): boolean {
  if (mayHaveFlag(rest, SIDE_EFFECT_OPTIONS)) return true
  // `git grep -O<program>` opens the files that match in it; for `git diff`, -O is an order file.
  if (subcommand === 'grep') return hasShortFlag(rest, 'O')
  if (subcommand === 'ls-remote' || subcommand === 'remote') {
    return rest.some(arg => !arg.startsWith('-') && REMOTE_ADDRESS_RE.test(arg))
  }
  return false
}

/**
 * The two `gh` forms that poll until CI finishes: `gh run watch` and
 * `gh pr checks --watch`. There are no others — no `git` command watches, and
 * `gh run rerun`/`gh workflow run` return immediately.
 *
 * They are singled out because they invert two of this tool's defaults: the
 * 2-minute ceiling would kill nearly every one of them, and the answer is the
 * LAST thing they print rather than the first.
 */
function classifyWatch(binary: GitBinary, args: readonly string[]): boolean {
  if (binary !== 'gh') return false
  const family = args[0]
  if (family === 'run') return args[1] === 'watch'
  if (family === 'pr' && args[1] === 'checks') return hasAnyFlag(args, ['--watch'])
  return false
}

/**
 * Forms that cannot work through this tool. Each names the flag that makes the
 * same intent work, so the refusal is a signpost rather than a wall.
 */
function interactiveRefusal(
  binary: GitBinary,
  sub: string,
  rest: readonly string[],
): string | null {
  if (binary === 'gh') {
    if (sub === 'auth' && rest[0] === 'login') {
      return '`gh auth login` needs a terminal to prompt on. Run it yourself outside the agent, or use `gh auth login --with-token` from Bash.'
    }
    if (
      (sub === 'pr' || sub === 'issue' || sub === 'repo') &&
      rest[0] === 'create' &&
      rest.length === 1
    ) {
      return `\`gh ${sub} create\` with no flags prompts interactively. Pass the values instead — for a PR that is \`--title\` and \`--body\`.`
    }
    return null
  }

  // stdin-driven: nothing ever writes to the child's stdin, so these block
  // until the timeout rather than failing.
  const patchy =
    hasShortFlag(rest, 'p') ||
    hasShortFlag(rest, 'i') ||
    hasAnyFlag(rest, ['--patch', '--interactive'])
  switch (sub) {
    case 'add':
    case 'checkout':
    case 'restore':
    case 'clean':
      if (patchy) {
        return `\`git ${sub}\` in patch/interactive mode reads from a terminal this tool does not have, and would hang until the timeout. Select the paths or hunks explicitly instead.`
      }
      break
    case 'stash': {
      // Only a push picks hunks off a terminal — `git stash -p` is an implicit
      // one. `stash show -p` / `list -p` print a diff and were refused as
      // interactive (2026-12-13..18 census).
      const implicit = rest[0] === undefined || rest[0].startsWith('-')
      const verb = implicit ? 'push' : rest[0]
      if (patchy && (verb === 'push' || verb === 'save')) {
        return `\`git stash${implicit ? '' : ` ${verb}`}\` in patch/interactive mode reads from a terminal this tool does not have, and would hang until the timeout. Name the paths to stash instead (\`git stash push -- <path>\`).`
      }
      break
    }
    case 'rebase':
      if (hasAnyFlag(rest, ['--interactive']) || hasShortFlag(rest, 'i')) {
        return '`git rebase -i` opens an editor, and the editor here is pinned to `true` — the todo list would be accepted unedited, silently rebasing nothing. Use the non-interactive form (`--onto`, `--exec`) or do it outside the agent.'
      }
      break
    case 'commit': {
      const hasMessage =
        hasShortFlag(rest, 'm') ||
        hasShortFlag(rest, 'C') ||
        hasAnyFlag(rest, [
          '--message',
          '--file',
          '-F',
          '--reuse-message',
          '--no-edit',
          '--fixup',
          '--squash',
        ])
      if (!hasMessage) {
        return '`git commit` with no message opens an editor, which is pinned to `true` here, so git aborts on the empty message. Pass `-m "…"` (or `--no-edit` when amending).'
      }
      break
    }
    case 'tag':
      if (
        hasAnyFlag(rest, ['-a', '--annotate', '-s', '--sign']) &&
        !hasShortFlag(rest, 'm') &&
        !hasAnyFlag(rest, ['--message', '-F', '--file'])
      ) {
        return '`git tag -a` with no message opens an editor, which is pinned to `true` here. Pass `-m "…"`.'
      }
      break
    case 'config':
      if (hasAnyFlag(rest, ['--edit', '-e'])) {
        return '`git config --edit` opens an editor this tool cannot drive. Set the key directly instead.'
      }
      break
    case 'mergetool':
      return '`git mergetool` waits on an external merge program. Resolve the conflicted files with Edit instead.'
    case 'difftool':
      if (!hasAnyFlag(rest, ['--no-prompt', '-y', '--yes'])) {
        return '`git difftool` prompts before each file. Use `git diff`, or pass `--no-prompt`.'
      }
      break
    case 'send-email':
      return '`git send-email` prompts interactively and would hang. Run it outside the agent.'
    default:
      break
  }
  return null
}

export type GitCommandRefusal = {
  ok: false
  /** Model-facing, names what to do instead. */
  reason: string
}

export type GitCommandAccepted = {
  ok: true
  /**
   * The element as it runs: as sent, on one line where a backslash continued
   * it, and with `quoteLiteralWords`' quotes around any plain argument bash
   * would have misread.
   */
  command: string
  /** The git/gh command in front: `command` without its filters and `2>&1`. */
  core: string
  /**
   * Each stage piped after `core`, as it runs — `grep -v remotes`,
   * `head -5`. Its verb reads stdin (`FILTER_VERBS`); whether it only reads
   * is `readOnly.ts`'s to say.
   */
  filters: readonly string[]
  /**
   * A filter other than a head/tail trim: the output is the shape the model
   * asked for, so `run.ts` returns it as printed, never summarized.
   */
  raw: boolean
  binary: GitBinary
  /** Tokens after the binary, with quoting resolved: `-m "a b"` is one token. */
  args: readonly string[]
  /** The verdict on `core` alone, before `dir` or any filter is weighed. */
  readOnly: boolean
  /** The directory a `-C` runs it in. */
  dir?: string
  /** `gh run watch` / `gh pr checks --watch` — polls until CI finishes. */
  watch: boolean
}

export type ParsedGitCommand = GitCommandAccepted | GitCommandRefusal

/** A word bash may expand into a flag: `{--output=f,a}`, a `*` that takes in a file named like one, `--outpu*`. */
const MAY_BECOME_FLAG_RE = /^(?:[-'][^=]*)?[*?[{~]/

/**
 * Whether bash may hand the command a flag that `resolveArgs` did not see.
 * None of the 1,420 distinct reads on record by 2026-12-24 has such a word.
 */
function mayGainFlag(core: string): boolean {
  const words = withoutQuoted(core).split(WHITESPACE_RE)
  const paths = words.indexOf('--')
  return words.slice(0, paths === -1 ? undefined : paths).some(word => MAY_BECOME_FLAG_RE.test(word))
}

/** Classify an already-accepted command. */
function classifyReadOnly(binary: GitBinary, args: readonly string[], core: string): boolean {
  if (mayGainFlag(core)) return false
  if (binary === 'gh') return classifyGh(args, core)
  const { subcommand, rest, repointed } = resolveGitSubcommand(args)
  if (!subcommand || repointed || doesMoreThanRead(subcommand, rest)) return false
  if (ALWAYS_READ_GIT.has(subcommand)) return true
  if (FLAG_SENSITIVE_GIT.has(subcommand)) {
    return classifyFlagSensitiveGit(subcommand, rest)
  }
  return false
}

/** A filter's verb: its first word, when bash reads it as written. */
function filterVerb(filter: string): string | null {
  const first = bashWords(filter)[0]
  return first === undefined || first.quoted ? null : filter.slice(first.start, first.end)
}

/**
 * Why a stage piped after the git/gh command cannot run here, or null. Its
 * text was already scanned with the rest; this is about what it runs — its
 * arguments are `readOnly.ts`'s. `sent` is the whole command as the model
 * wrote it, for the message.
 */
function filterVerbRefusal(filter: string, sent: string): string | null {
  const shown = oneLineCommand(sent)
  const verb = filterVerb(filter)
  if (verb === null) {
    return `\`${shown}\` has a pipe with no command after it. Drop it, or pipe into a filter.`
  }
  if (!FILTER_VERBS.has(verb)) {
    return `\`${shown}\` pipes into \`${verb}\`, which is not a filter this tool runs. After git or gh it takes ${[...FILTER_VERBS].join(', ')}. Use Bash for that pipeline.`
  }
  return null
}

export function parseGitCommand(raw: string): ParsedGitCommand {
  const sent = raw.trim()
  const command = quoteLiteralWords(joinContinuedLines(sent))
  if (!command) {
    return { ok: false, reason: 'Empty command.' }
  }

  const binary = LEADING_WORD_RE.exec(command)?.[1] ?? ''
  if (!BINARY_SET.has(binary)) {
    return {
      ok: false,
      reason: `\`${oneLineCommand(sent)}\` does not start with \`git\` or \`gh\`. Run it with Bash instead.`,
    }
  }

  // The whole command, so a refusal names the whole argument it found an
  // operator in — `--grep=(web|ui)`, not the `--grep=(web` before its `|`.
  const { core, filters, cut } = splitFilterTail(command)
  const hazard = scanShellHazards(command, sent, cut)
  if (hazard !== null) {
    return { ok: false, reason: hazard }
  }
  for (const filter of filters) {
    const refusal = filterVerbRefusal(filter, sent)
    if (refusal !== null) return { ok: false, reason: refusal }
  }

  const args = resolveArgs(core)
  if (args === null) {
    return {
      ok: false,
      reason: `\`${oneLineCommand(sent)}\` could not be read as a single plain command — the quoting is ambiguous. Simplify it, or run it with Bash, which parses shell syntax properly.`,
    }
  }
  const typedBinary = binary as GitBinary
  const { subcommand, rest, dir }: Pick<Resolved, 'subcommand' | 'rest' | 'dir'> =
    typedBinary === 'git'
      ? resolveGitSubcommand(args)
      : { subcommand: args[0] ?? '', rest: args.slice(1) }
  const refusal = interactiveRefusal(typedBinary, subcommand, rest)
  if (refusal !== null) {
    return { ok: false, reason: refusal }
  }

  const watch = classifyWatch(typedBinary, args)
  // A watch is followed live and its idle watchdog reads the stream; `tail`
  // or `grep` buffers until the command ends, so the watch would look silent
  // and be stopped as a stall. The result is already collapsed to the final
  // refresh, which is what a filter was after.
  if (watch && core !== command) {
    return {
      ok: false,
      reason: `\`${oneLineCommand(sent)}\` is a watch, which the tool follows live and collapses to its final refresh — send it plain, with nothing after it.`,
    }
  }

  return {
    ok: true,
    command,
    core,
    filters,
    raw: filters.some(filter => !TRIM_VERBS.has(filterVerb(filter) ?? '')),
    binary: typedBinary,
    args,
    readOnly: classifyReadOnly(typedBinary, args, core),
    dir,
    watch,
  }
}

export function acceptsGitCommand(raw: string): boolean {
  return parseGitCommand(raw).ok
}

/** Fail-closed the other way: an unparsed command is not treated as a watch. */
export function isWatchGitCommand(raw: string): boolean {
  const parsed = parseGitCommand(raw)
  return parsed.ok && parsed.watch
}

/**
 * The `<family> <action>` pair a `gh` command resolves to — `pr checks`,
 * `run view` — or `null` for anything else, `git` included.
 *
 * Exported for the same reason as `gitSubcommandOf`: a caller that needs to
 * recognise one `gh` shape should ask the tokenizer that already resolved the
 * quoting, not re-split the string and hope.
 */
export function ghCommandPair(raw: string): string | null {
  const parsed = parseGitCommand(raw)
  if (!parsed.ok || parsed.binary !== 'gh') return null
  const family = parsed.args[0]
  const action = parsed.args[1]
  if (family === undefined || action === undefined) return null
  return `${family} ${action}`
}

/**
 * The `git` subcommand a command string resolves to, past any global options,
 * or `null` when it is not a `git` command at all.
 *
 * Exported so callers that need to recognise a subcommand do it through this
 * tokenizer rather than with a regex of their own: `resolveGitSubcommand`
 * already knows that `-c x=y` and `--git-dir d` swallow a following value,
 * which is the part a hand-written pattern gets wrong. It also keeps those
 * callers off a pattern like `(?:-\S+\s+|--\S+\s+)*`, whose two branches match
 * the same text and so backtrack exponentially when the subcommand does not
 * match (CodeQL flagged exactly that in `delta.ts`).
 */
export function gitSubcommandOf(raw: string): string | null {
  const tokens = raw.trim().split(WHITESPACE_RE)
  if (tokens[0] !== 'git') return null
  return resolveGitSubcommand(tokens.slice(1)).subcommand
}

/**
 * The subcommand of a `git` command that acts on the repository it runs in:
 * null for anything but `git`, and when a `-C`, `--git-dir` or `-c` global
 * points it somewhere else.
 */
export function inPlaceGitSubcommandOf(raw: string): string | null {
  const tokens = raw.trim().split(WHITESPACE_RE)
  if (tokens[0] !== 'git') return null
  const { subcommand, repointed, dir } = resolveGitSubcommand(tokens.slice(1))
  return repointed || dir !== undefined ? null : subcommand
}
