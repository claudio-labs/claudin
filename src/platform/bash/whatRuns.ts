import { type Assignment, type Command, forEachChild, parse, type SyntaxNode, type Word } from 'unbash'
import { extractOutputRedirections, splitCommand_DEPRECATED } from 'src/platform/bash/commands.js'
import { logForDebugging } from 'src/shared/debug.js'
import { errorMessage } from 'src/shared/errors.js'
import { expandPath } from 'src/shared/fs/path.js'

/** `cwd` is the directory each runs in, as far as the text tells: nobody knows where a `cd "$(x)"` goes. */
export type WhatRuns = {
  /** Each command without its redirections, and so with and without its assignments: `A=1 rm "$x"`, `rm "$x"`. */
  commands: { text: string; cwd: string }[]
  redirections: { operator: string; target: string; cwd: string }[]
}

/**
 * Programs that run the command after their own options, and which of those
 * options take the next word as their value. A shell runs the text after `-c`.
 */
const RUNNERS: ReadonlyMap<string, string> = new Map([
  ['bash', 'Oo'],
  ['builtin', ''],
  ['command', ''],
  ['dash', 'o'],
  ['env', 'CPSu'],
  ['exec', 'a'],
  ['nice', 'n'],
  ['nohup', ''],
  ['sh', 'o'],
  ['stdbuf', 'eio'],
  ['sudo', 'CDRTUghprtu'],
  ['time', 'fo'],
  ['timeout', 'ks'],
  ['xargs', 'EIJLPRSadns'],
  ['zsh', 'o'],
])
const LONG_WITH_VALUE_RE =
  /^--(?:adjustment|arg-file|chdir|delimiter|error|group|input|kill-after|max-args|max-chars|max-procs|output|signal|unset|user)$/
const SHELL_RE = /^(?:ba|da|z)?sh$/
const ASSIGNMENT_RE = /^\w+=/
const FIND_RUNS_RE = /^-(?:exec|ok)(?:dir)?$/
const FIND_ENDS_RE = /^[;+]$/
const SYSTEM_DIR_RE = /^\/(?:usr\/)?s?bin\//
const CD_RE = /^(?:cd|pushd)$/
const VARIABLE_RE = /\$(?:\{(\w+)\}|(\w+))/g
/** No path is longer, and `S=$S$S`, again and again, is. */
const MAX_PATH_CHARS = 4_096
/** What only the shell can tell the value of, and the byte no path has. */
const AT_RUN_TIME_RE = /[$`*?[{\0]/
/** What a rule can name by the word that opens it (`while:*`), and its first line: `while true`. */
const KEYWORDS: ReadonlySet<SyntaxNode['type']> = new Set(['ArithmeticFor', 'Case', 'For', 'If', 'Select', 'While'])
const FIRST_LINE_RE = /^[^;\n]*/
/**
 * How much is read of a text, in times its length. Each command costs a check,
 * and one has a few others in it: thousands in a row (`env env …`, `$($(…`) are
 * a model that repeats itself, which would hold the session for minutes. So do
 * the directories of `cd a; cd a; …`, each one longer.
 */
const MAX_TIMES_READ = 30

/** What the text tells of a shell: where it is, and its variables, for `S=/tmp/x; cd $S`. */
type Shell = { cwd: string; variables: ReadonlyMap<string, string> }

/**
 * What `source` runs, wherever in it that stands: in a block, a function or a
 * substitution, behind `xargs` or `find -exec`, in the text given to `sh -c`.
 *
 * For rules that deny or ask. Nothing may be allowed on its word: a program
 * named only at run time (`$x y`) is not in it, nor is all of zsh's own syntax.
 */
export function whatRuns(source: string, cwd: string): WhatRuns {
  const commands = new Map<string, WhatRuns['commands'][number]>()
  const redirections: WhatRuns['redirections'] = []
  let left = MAX_TIMES_READ * source.length
  const add = (text: string, shell: Shell): void => {
    if (text !== '') commands.set(`${shell.cwd}\n${text}`, { text, cwd: shell.cwd })
    left -= text.length + Math.max(0, shell.cwd.length - cwd.length)
  }

  type Visit = { text: string; node: SyntaxNode; shell: Shell }
  /** Texts that are no bash: zsh's own syntax, or a typo. */
  const misread = new Map<string, Shell>()
  const read = (text: string, shell: Shell): Visit[] => {
    try {
      return [{ text, node: parse(text), shell }]
    } catch (error) {
      // `f() f() …`, a few thousand times, overflows the parser's stack.
      logForDebugging(`No syntax tree of a command: ${errorMessage(error)}`)
      misread.set(text, { ...shell })
      return []
    }
  }

  // Depth first and in the order of the text: a `cd` is met before what follows
  // it. By a stack of its own: `((1+1+…` nests deeper than calls can.
  const stack = read(source, { cwd, variables: new Map() })
  for (let visit = stack.pop(); visit !== undefined && left > 0; visit = stack.pop()) {
    const { node } = visit
    // What stands in escaped backticks has a source of its own.
    const text = (node.type === 'Script' ? node.source : undefined) ?? visit.text
    // A `cd` moves what comes after it in the same list: the block it is in may
    // not run, and a substitution or a part of a pipeline is another shell.
    const shell = node.type === 'Script' || node.type === 'CompoundList' ? { ...visit.shell } : visit.shell
    const piped = node.type === 'Pipeline' && node.commands.length > 1
    const inner: Visit[] = []
    forEachChild(node, child => void inner.push({ text, node: child, shell: piped ? { ...shell } : shell }))

    const written = (): string => text.slice(node.pos, node.end)
    if (node.type === 'Script' && node.errors?.length) misread.set(written(), { ...shell })
    const opensWithKeyword = KEYWORDS.has(node.type) || (node.type === 'Pipeline' && node.prefixes.length > 0)
    if (opensWithKeyword) add(FIRST_LINE_RE.exec(written())![0], shell)
    if (node.type === 'Command' || node.type === 'Redirected') {
      for (const each of node.redirects) {
        if (each.type === 'Redirect' && each.target) redirections.push({ operator: each.operator, target: each.target.value, cwd: shell.cwd })
      }
    }
    if (node.type === 'Command') {
      add(asRulesNameIt(node), shell)
      if (!node.name) shell.variables = withAssignments(node, shell.variables)
    }
    if (node.type === 'Command' && node.name) {
      const texts: string[] = []
      const before = { ...shell }
      for (const run of withThoseItRuns([node.name, ...node.args].map(asArgument), texts)) {
        add(run.map(word => word.text).join(' '), before)
        // `"rm" x` and `/bin/rm x` are `rm x` to a rule.
        add([programOf(run), ...run.slice(1).map(word => word.text)].join(' '), before)
        shell.cwd = cwdAfter(run, shell)
        if (left <= 0) break
      }
      for (const given of texts) inner.push(...read(given, { ...before }))
    }
    for (const each of inner.reverse()) stack.push(each)
  }
  // Then the splitter's parts too.
  for (const [text, shell] of misread) {
    for (const part of splitCommand_DEPRECATED(text)) {
      if (left <= 0) break
      add(part, shell)
      shell.cwd = cwdAfter(part.split(' ').map(word => ({ text: word, value: word })), shell)
    }
    for (const each of extractOutputRedirections(text).redirections) redirections.push({ ...each, cwd: shell.cwd })
  }
  return { commands: [...commands.values()], redirections }
}

/** A command with what stands around its words, for a rule about that: `A=1 *`, `cat <<*`. The heredocs are empty. */
function asRulesNameIt({ prefix, name, args, redirects }: Command): string {
  const assignments = prefix.filter(each => each.type === 'Assignment')
  const ends = redirects.flatMap(each => (each.type === 'HereDoc' && each.delimiter ? [each.delimiter] : []))
  const line = [...assignments, ...(name ? [name] : []), ...args].map(({ text }) => text)
  return [...line, ...ends.map(({ text }) => `<<${text}`)].join(' ') + ends.map(({ value }) => `\n${value}`).join('')
}

type Argument = { text: string; value: string }

function asArgument(word: Word | Assignment): Argument {
  return { text: word.text, value: word.type === 'Word' ? word.value : word.text }
}

function programOf(words: readonly Argument[]): string {
  return words[0]!.value.replace(SYSTEM_DIR_RE, '')
}

function withAssignments({ prefix }: Command, before: Shell['variables']): Shell['variables'] {
  const variables = new Map(before)
  for (const each of prefix) {
    if (each.type !== 'Assignment') continue
    variables.set(each.name, each.value.type === 'Word' && !each.append ? writtenOut(each.value.value, variables) : '')
  }
  return variables
}

/** `word` with the variables that have a value written out, or nothing when that is no path. */
function writtenOut(word: string, variables: Shell['variables']): string {
  const path = word.replace(VARIABLE_RE, (use, braced, bare) => variables.get(braced ?? bare) || use)
  return path.length > MAX_PATH_CHARS ? '' : path
}

/** Where `shell` is after `words`. */
function cwdAfter(words: readonly Argument[], { cwd, variables }: Shell): string {
  const target = CD_RE.test(programOf(words)) ? words.slice(1).find(word => !word.value.startsWith('-')) : undefined
  const path = target && writtenOut(target.value, variables)
  return path === undefined || AT_RUN_TIME_RE.test(path) ? cwd : expandPath(path, cwd)
}

/** `command`, the one it runs, the one that runs, and so on. A text for a shell goes to `texts`. */
function* withThoseItRuns(command: readonly Argument[], texts: string[]): Generator<readonly Argument[]> {
  // Where each starts and ends, in the order they are found.
  const ranges = new Map([[0, command.length]])
  for (const [start, end] of ranges) {
    const words = command.slice(start, end)
    yield words
    const program = programOf(words)
    const valued = RUNNERS.get(program)
    if (program === 'eval') texts.push(words.slice(1).map(word => word.value).join(' '))
    else if (program === 'find') {
      for (let i = 1; i < words.length; i++) {
        if (!FIND_RUNS_RE.test(words[i]!.value)) continue
        const from = i + 1
        while (i < words.length && !FIND_ENDS_RE.test(words[i]!.value)) i++
        if (from < i) ranges.set(start + from, start + i)
      }
    } else if (valued !== undefined) {
      const options = readOptions(words, valued)
      let at = options.end
      if (SHELL_RE.test(program)) {
        if (options.letters.includes('c') && at < words.length) texts.push(words[at]!.value)
      } else if (program !== 'command' || !/v/i.test(options.letters)) {
        // `timeout` has its duration there, and `env` its assignments.
        if (program === 'timeout') at++
        while (at < words.length && ASSIGNMENT_RE.test(words[at]!.value)) at++
        if (at < words.length) ranges.set(start + at, end)
      }
    }
  }
}

/** The letters of a runner's short options, and where the words after its options and their values begin. */
function readOptions(words: readonly Argument[], valued: string): { letters: string; end: number } {
  let letters = ''
  let end = 1
  for (; end < words.length && words[end]!.value.startsWith('-'); end++) {
    const { value } = words[end]!
    if (value.startsWith('--')) {
      if (LONG_WITH_VALUE_RE.test(value)) end++
      continue
    }
    // The first letter that takes a value has it in the rest of the word (`-n1`), or in the next (`-0n 1`).
    const own = value.slice(1)
    const takes = [...own].findIndex(letter => valued.includes(letter))
    letters += takes === -1 ? own : own.slice(0, takes + 1)
    if (takes !== -1 && takes === own.length - 1) end++
  }
  return { letters, end }
}
