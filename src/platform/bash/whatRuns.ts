import { type Assignment, forEachChild, parse, type SyntaxNode, type Word } from 'unbash'
import { splitCommand_DEPRECATED } from 'src/platform/bash/commands.js'

/** `moved`: a `cd` ran before it in the same shell, so its relative paths are of another directory. */
type Moved = { moved: boolean }

export type WhatRuns = {
  /** Each command, its assignments and redirections apart: `rm "$x"` of `A=1 rm "$x" 2>&1`. */
  commands: ({ text: string } & Moved)[]
  redirections: ({ operator: string; target: string } & Moved)[]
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
const SHELL_RE = /^(?:ba|da|z)?sh$/
/** What else stands before the command: `A=1`, or the time or count a runner was given. */
const NO_PROGRAM_RE = /^(?:\w+=|\d[\d.]*[smhd]?$)/
const FIND_RUNS_RE = /^-(?:exec|ok)(?:dir)?$/
const SYSTEM_DIR_RE = /^\/(?:usr\/)?s?bin\//
/**
 * How much is read of a text, in times its length. Each command costs a check,
 * and one has a few others in it: thousands in a row (`env env …`, `$($(…`) are
 * a model that repeats itself, which would hold the session for minutes.
 */
const MAX_TIMES_READ = 30

/** What runs in a shell of its own, or (a function) not where it stands: a `cd` in there moves nothing after it. */
const OWN_SHELL: ReadonlySet<SyntaxNode['type']> = new Set([
  'ArithmeticCommandExpansion',
  'CommandExpansion',
  'Function',
  'ProcessSubstitution',
  'Subshell',
])

/**
 * What `source` runs, wherever in it that stands: in a block, a function or a
 * substitution, behind `xargs` or `find -exec`, in the text given to `sh -c`.
 * `leaves` tells the commands that change the directory.
 *
 * For rules that deny or ask. Nothing may be allowed on its word: a program
 * named only at run time (`$x y`) is not in it, nor is all of zsh's own syntax.
 */
export function whatRuns(source: string, leaves: (command: string) => boolean): WhatRuns {
  const commands = new Map<string, WhatRuns['commands'][number]>()
  const redirections: WhatRuns['redirections'] = []
  let left = MAX_TIMES_READ * source.length
  const add = (text: string, moved: boolean): void => {
    commands.set(`${moved} ${text}`, { text, moved })
    left -= text.length
  }
  const misread = new Set<string>()

  // Depth first and in the order of the text: a `cd` is met before what follows it.
  type Visit = { text: string; node: SyntaxNode; shell: Moved }
  const stack: Visit[] = [{ text: source, node: parse(source), shell: { moved: false } }]
  for (let visit = stack.pop(); visit !== undefined && left > 0; visit = stack.pop()) {
    const { text, node } = visit
    const shell = OWN_SHELL.has(node.type) ? { ...visit.shell } : visit.shell
    const piped = node.type === 'Pipeline' && node.commands.length > 1
    const inner: Visit[] = []
    forEachChild(node, child => void inner.push({ text, node: child, shell: piped ? { ...shell } : shell }))

    if (node.type === 'Command' || node.type === 'Redirected') {
      for (const each of node.redirects) {
        if (each.type === 'Redirect' && each.target) redirections.push({ operator: each.operator, target: each.target.value, ...shell })
      }
    }
    if (node.type === 'Command' && node.name) {
      const texts: string[] = []
      const { moved } = shell
      for (const words of withThoseItRuns([node.name, ...node.args].map(asWord), texts)) {
        add(words.map(word => word.text).join(' '), moved)
        // `"rm" x` and `/bin/rm x` are `rm x` to a rule.
        const bare = [programOf(words), ...words.slice(1).map(word => word.text)].join(' ')
        add(bare, moved)
        if (leaves(bare)) shell.moved = true
        if (left <= 0) break
      }
      for (const given of texts) inner.push({ text: given, node: parse(given), shell: { moved } })
    }
    if (node.type === 'Script' && node.errors?.length) misread.add(text)
    for (const each of inner.reverse()) stack.push(each)
  }
  // No bash: zsh's own syntax, or a typo. Then the splitter's parts too.
  for (const text of misread) {
    const parts = splitCommand_DEPRECATED(text)
    const moved = parts.some(leaves)
    for (const part of parts) add(part, moved)
  }
  return { commands: [...commands.values()], redirections }
}

type Argument = { text: string; value: string }

function asWord(word: Word | Assignment): Argument {
  return { text: word.text, value: word.type === 'Word' ? word.value : word.text }
}

function programOf(words: readonly Argument[]): string {
  return words[0]!.value.replace(SYSTEM_DIR_RE, '')
}

/** `command`, the one it runs, the one that runs, and so on. A text for a shell goes to `texts`. */
function* withThoseItRuns(command: readonly Argument[], texts: string[]): Generator<readonly Argument[]> {
  const starts = new Set([0])
  for (const start of starts) {
    const words = command.slice(start)
    yield words
    const program = programOf(words)
    const valued = RUNNERS.get(program)
    if (program === 'eval') texts.push(words.slice(1).map(word => word.value).join(' '))
    else if (program === 'find') {
      words.forEach((word, i) => {
        if (FIND_RUNS_RE.test(word.value) && i + 1 < words.length) starts.add(start + i + 1)
      })
    } else if (valued !== undefined) {
      const { options, end } = readOptions(words, valued)
      const given = words[end]
      if (given === undefined) continue
      if (SHELL_RE.test(program)) {
        if (/c/.test(options)) texts.push(given.value)
      } else if (program !== 'command' || !/v/i.test(options)) starts.add(start + end)
    }
  }
}

/** The letters of a runner's short options, and where the words after its options and their values begin. */
function readOptions(words: readonly Argument[], valued: string): { options: string; end: number } {
  let options = ''
  let end = 1
  for (; end < words.length; end++) {
    const { value } = words[end]!
    if (!value.startsWith('-')) {
      if (NO_PROGRAM_RE.test(value)) continue
      break
    }
    if (value.startsWith('--')) continue
    // The first letter that takes a value has it in the rest of the word (`-n1`), or in the next (`-0n 1`).
    const letters = value.slice(1)
    const takes = [...letters].findIndex(letter => valued.includes(letter))
    options += takes === -1 ? letters : letters.slice(0, takes + 1)
    if (takes === letters.length - 1 && takes !== -1) end++
  }
  return { options, end }
}
