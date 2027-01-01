import { type Assignment, forEachChild, parse, type SyntaxNode, type Word } from 'unbash'
import { logForDebugging } from 'src/shared/debug.js'
import { errorMessage } from 'src/shared/errors.js'
import { expandPath } from 'src/shared/fs/path.js'

/** `cwd` is the directory each runs in, as far as the text tells. */
export type WhatRuns = {
  /** Each command without its redirections, and if it has assignments, with and without them: `A=1 rm "$x"`, `rm "$x"`. */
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
const VARIABLE_RE = /\$(?:\{(\w+)\}|(\w+))/g
/** What only the shell can tell the value of, and the byte no path has. */
const AT_RUN_TIME_RE = /[$`*?[{\0]/
const FIXED_PATH_RE = /^[/~]/
/** No path is longer, and `S=$S$S`, again and again, is. */
const MAX_PATH_CHARS = 4_096
/**
 * How much is read of a text, in times its length. Each command costs a check,
 * and one has a few others in it: thousands in a row (`env env …`, `$($(…`) are
 * a model that repeats itself, which would hold the session for minutes. So
 * does the directory of `cd a; cd a; …`, from the length no real one has.
 */
const MAX_TIMES_READ = 30
const LONG_DIRECTORY_CHARS = 300

/** `lost` after a `cd "$(x)"`, which goes where nobody knows: what follows is judged from where the shell was. */
type Place = { cwd: string; lost: boolean }
/** What the text tells of a shell: `last` is for `cd -`, `pushed` for `popd`, the variables for `S=/tmp/x; cd $S`. */
type Shell = { at: Place; last: Place; pushed: readonly Place[]; variables: ReadonlyMap<string, string> }

/**
 * What `source` runs, wherever in it that stands: in a block, a function or a
 * substitution, behind `xargs` or `find -exec`, in the text given to `sh -c`.
 *
 * For rules that deny or ask, beside the splitter's reading. Nothing may be
 * allowed on its word: a program named only at run time (`$x y`) is not in it,
 * nor is all of zsh's own syntax.
 */
export function whatRuns(source: string, cwd: string): WhatRuns {
  const commands = new Map<string, WhatRuns['commands'][number]>()
  const redirections: WhatRuns['redirections'] = []
  let left = MAX_TIMES_READ * source.length
  const add = (words: readonly { text: string }[], { at: { cwd } }: Shell): void => {
    const text = words.map(word => word.text).join(' ')
    commands.set(`${cwd}\n${text}`, { text, cwd })
    left -= text.length + Math.max(0, cwd.length - LONG_DIRECTORY_CHARS)
  }

  type Visit = { node: SyntaxNode; shell: Shell }
  const read = (text: string, shell: Shell): Visit[] => {
    try {
      return [{ node: parse(text), shell }]
    } catch (error) {
      // `f() f() …`, a few thousand times, overflows the parser's stack.
      logForDebugging(`No syntax tree of a command: ${errorMessage(error)}`)
      return []
    }
  }

  // Depth first and in the order of the text: a `cd` is met before what follows
  // it. By a stack of its own: `((1+1+…` nests deeper than calls can.
  const start = { cwd, lost: false }
  const stack = read(source, { at: start, last: start, pushed: [], variables: new Map() })
  for (let visit = stack.pop(); visit !== undefined && left > 0; visit = stack.pop()) {
    const { node } = visit
    // A `cd` moves what comes after it in the same list: the block it is in may
    // not run, and a substitution or a part of a pipeline is another shell.
    const shell = node.type === 'Script' || node.type === 'CompoundList' ? { ...visit.shell } : visit.shell
    const piped = node.type === 'Pipeline' && node.commands.length > 1
    const inner: Visit[] = []
    forEachChild(node, child => void inner.push({ node: child, shell: piped ? { ...shell } : shell }))

    if (node.type === 'Command' || node.type === 'Redirected') {
      for (const each of node.redirects) {
        if (each.type === 'Redirect' && each.target) redirections.push({ operator: each.operator, target: each.target.value, cwd: shell.at.cwd })
      }
    }
    if (node.type === 'Command') {
      const assignments = node.prefix.filter(each => each.type === 'Assignment')
      if (!node.name) assignments.forEach(each => assign(each, shell))
      else {
        const words = [node.name, ...node.args].map(asArgument)
        const texts: string[] = []
        const before = { ...shell }
        if (assignments.length > 0) add([...assignments, ...words], before)
        for (const run of withThoseItRuns(words, texts)) {
          add(run, before)
          // `"rm" x` and `/bin/rm x` are `rm x` to a rule.
          add([{ text: programOf(run) }, ...run.slice(1)], before)
          move(run, shell)
          if (left <= 0) break
        }
        for (const given of texts) inner.push(...read(given, { ...before }))
      }
    }
    for (const each of inner.reverse()) stack.push(each)
  }
  return { commands: [...commands.values()], redirections }
}

type Argument = { text: string; value: string }

function asArgument(word: Word | Assignment): Argument {
  return { text: word.text, value: word.type === 'Word' ? word.value : word.text }
}

function programOf(words: readonly Argument[]): string {
  return words[0]!.value.replace(SYSTEM_DIR_RE, '')
}

function assign({ name, value, append }: Assignment, shell: Shell): void {
  const known = value.type === 'Word' && !append ? writtenOut(value.value, shell.variables) : ''
  shell.variables = new Map(shell.variables).set(name, known)
}

/** `word` with the variables that have a value written out, or nothing when that is no path. */
function writtenOut(word: string, variables: Shell['variables']): string {
  const path = word.replace(VARIABLE_RE, (use, braced, bare) => variables.get(braced ?? bare) || use)
  return path.length > MAX_PATH_CHARS ? '' : path
}

/** Moves `shell` where `words` do. */
function move(words: readonly Argument[], shell: Shell): void {
  const program = programOf(words)
  const { at, last, pushed, variables } = shell
  if (program === 'popd') {
    shell.at = pushed[0] ?? at
    shell.pushed = pushed.slice(1)
  } else if (program === 'cd' && words[1]?.value === '-') {
    shell.at = last
  } else if (program === 'cd' || program === 'pushd') {
    const path = writtenOut(words.slice(1).find(word => !word.value.startsWith('-'))?.value ?? '~', variables)
    const unknown = AT_RUN_TIME_RE.test(path) || (at.lost && !FIXED_PATH_RE.test(path))
    shell.at = unknown ? { ...at, lost: true } : { cwd: expandPath(path, at.cwd), lost: false }
    if (program === 'pushd') shell.pushed = [at, ...pushed]
  } else return
  shell.last = at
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
