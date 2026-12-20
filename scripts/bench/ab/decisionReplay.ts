/**
 * The pure half of thinking-replay.ts's decision-point mode (2026-12-20): the
 * request `--request` names, the one-text swaps that leave the history alone,
 * and what the model's next action read, wrote and ran. Kept apart from the
 * script, which needs a recorded run and spends API calls, so the scoring is
 * tested on bodies written by hand (decisionReplay.test.ts).
 *
 * What it scores is ONE response at a decision point, by its tool calls:
 *
 * - Reads: a Read's `file_path`/`file_paths`, and the file arguments of the
 *   commands that print a file (cat, head, tail, sed, nl, less, more, bat) in
 *   a Bash call, resolved after the call's own `cd`. A glob is matched against
 *   the files the history listed. A search (grep, rg) is not a read, nor is a
 *   `wc -l`, nor a redirect target or a heredoc's body.
 * - Writes to tests: an edit tool's target, a Patch's file headers, or in a
 *   Bash call a redirect, a `tee`, a `sed -i`, a `writeFileSync` into a test
 *   path, or an `open(…, 'w'|'a')` in a command that names a test path.
 * - Runs tests: a test runner in a Bash command, a `then`, or Git `checks`.
 *
 * All of it reads the command text, not what ran: a heuristic, reported as one.
 */
import { posix } from 'node:path'
import type { ToolUse } from './wire-proxy'

type Json = Record<string, unknown>

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const REQUEST_REF_RE = /^(.+)#(\d+)$/

/** `<label>#<n>`, the way `--request` names one recorded request: `claudindev-r1.p1#2`. */
export function parseRequestRef(ref: string): { label: string; n: number } | null {
  const m = REQUEST_REF_RE.exec(ref.trim())
  return m ? { label: m[1]!, n: Number(m[2]) } : null
}

/**
 * The gate thinking-replay.ts reports, registered before any replay ran: a
 * variant passes when it reads every source file in at least 3/4 of its
 * replays while the control does in at most 1/4 — 6 of 8 against 2 of 8.
 */
export function passesGate(hits: number, replays: number, controlHits: number, controlReplays: number): boolean {
  return replays > 0 && controlReplays > 0 && hits >= Math.ceil(replays * 0.75) && controlHits <= Math.floor(controlReplays * 0.25)
}

// ---------------------------------------------------------------------------
// One-text swaps. Each throws when the text it swaps is not there, so a
// variant that would replay the control under another name fails before any
// request is sent.
// ---------------------------------------------------------------------------

function withToolDescription(base: Json, name: string, change: (description: string) => string): Json {
  let found = false
  const tools = (Array.isArray(base.tools) ? base.tools : []).map(tool => {
    if (!isRecord(tool) || tool.name !== name || typeof tool.description !== 'string') return tool
    found = true
    return { ...tool, description: change(tool.description) }
  })
  if (!found) throw new Error(`the body sends no ${name} tool description`)
  return { ...base, tools }
}

/** `base` with tool `name`'s description replaced by the one `other` sends. */
export function withToolDescriptionFrom(base: Json, other: Json, name: string): Json {
  const source = (Array.isArray(other.tools) ? other.tools : []).find(t => isRecord(t) && t.name === name)
  const replacement = isRecord(source) ? source.description : undefined
  if (typeof replacement !== 'string') throw new Error(`the other body sends no ${name} tool description`)
  return withToolDescription(base, name, () => replacement)
}

/** `base` without the paragraphs of tool `name`'s description that start with `lead`. */
export function withoutDescriptionParagraph(base: Json, name: string, lead: string): Json {
  return withToolDescription(base, name, description => {
    const paragraphs = description.split('\n\n')
    const kept = paragraphs.filter(p => !p.trimStart().startsWith(lead))
    if (kept.length === paragraphs.length) throw new Error(`no paragraph of the ${name} description starts with "${lead}"`)
    return kept.join('\n\n')
  })
}

/** `base` asking for its thinking with `display`. */
export function withThinkingDisplay(base: Json, display: string): Json {
  if (!isRecord(base.thinking)) throw new Error('the body asks for no thinking')
  return { ...base, thinking: { ...base.thinking, display } }
}

// ---------------------------------------------------------------------------
// The files the history listed
// ---------------------------------------------------------------------------

const TAG_RE = /<\/?[\w-]+[^>]*>/g
const PATH_LINE_RE = /^(?:\.\/)?([\w@+-][\w.@+-]*(?:\/[\w.@+-]+)*\.[A-Za-z0-9]+)$/

function resultText(block: Json): string {
  if (typeof block.content === 'string') return block.content
  return (Array.isArray(block.content) ? block.content : [])
    .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
}

/** `line` without tags, stripped until none is left: one pass leaves the tag a nested one wraps (`<<x>x>`). */
function withoutTags(line: string): string {
  let previous: string
  let current = line
  do {
    previous = current
    current = current.replace(TAG_RE, '')
  } while (current !== previous)
  return current
}

/**
 * The repo-relative paths a listing in the history printed (`git ls-files`,
 * `ls -R`): every tool_result line that is one relative path and nothing else.
 */
export function listedFiles(body: Json): string[] {
  const found = new Set<string>()
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'tool_result') continue
      for (const line of resultText(block).split('\n')) {
        const m = PATH_LINE_RE.exec(withoutTags(line).trim())
        if (m) found.add(m[1]!)
      }
    }
  }
  return [...found].sort()
}

// ---------------------------------------------------------------------------
// Scoring one response
// ---------------------------------------------------------------------------

const READ_PROGRAMS = new Set(['cat', 'head', 'tail', 'sed', 'nl', 'less', 'more', 'bat'])
const TEST_RUN_RE = /\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bpytest\b|\b(?:cargo|go)\s+test\b|\bvitest\b|\bjest\b/
const SEGMENT_SPLIT_RE = /&&|\|\||[;|\n]/
const WORD_RE = /"([^"]*)"|'([^']*)'|(\S+)/g
const HEREDOC_RE = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\b/g
const ENV_ASSIGNMENT_RE = /^\w+=/
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm
const REDIRECT_RE = />>?\s*([^\s;|&<>]+)/g
const TEE_RE = /\btee\s+(?:-a\s+)?([^\s;|&<>]+)/g
const SED_IN_PLACE_RE = /\bsed\s+-i\S*\s+(?:'[^']*'|"[^"]*"|\S+)\s+([^\s;|&<>]+)/g
const WRITE_FILE_SYNC_RE = /writeFileSync\(\s*['"]([^'"]+)['"]/g
const PY_WRITE_RE = /open\([^)]*['"][wa]\+?['"]/
const QUOTED_PATH_RE = /['"]([\w./-]+\.[A-Za-z0-9]+)['"]/g
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

export const isTestPath = (path: string): boolean =>
  /(?:^|\/)(?:tests?|__tests__)\//.test(path) || /[._](?:test|spec)\.[A-Za-z0-9]+$/.test(path)
const isSrcPath = (path: string): boolean => path.startsWith('src/') && !isTestPath(path)

function shellWords(text: string): string[] {
  return [...text.matchAll(WORD_RE)].map(m => m[1] ?? m[2] ?? m[3] ?? '')
}

/** The listed files `arg` names, read from `dir` (relative to `root`): one path, or a glob. */
function filesNamed(arg: string, dir: string, root: string, listed: readonly string[]): string[] {
  const relative = posix.relative(root, posix.resolve(root, dir, arg))
  if (/[*?[{]/.test(relative)) {
    const glob = new Bun.Glob(relative)
    return listed.filter(path => glob.match(path))
  }
  return listed.filter(path => path === relative)
}

function bashReads(command: string, root: string, listed: readonly string[]): string[] {
  const read: string[] = []
  let dir = '.'
  for (const segment of command.replace(HEREDOC_RE, '').split(SEGMENT_SPLIT_RE)) {
    const words = shellWords(segment)
    while (words.length > 0 && ENV_ASSIGNMENT_RE.test(words[0]!)) words.shift()
    const [program, ...args] = words
    if (program === undefined) continue
    if (program === 'cd') {
      dir = args[0] === undefined ? '.' : posix.relative(root, posix.resolve(root, dir, args[0])) || '.'
      continue
    }
    if (!READ_PROGRAMS.has(posix.basename(program))) continue
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '>' || arg === '>>' || arg === '<<' || arg === '2>') {
        i++
        continue
      }
      if (arg.startsWith('-') || arg.startsWith('>') || arg.startsWith('<')) continue
      read.push(...filesNamed(arg, dir, root, listed))
    }
  }
  return read
}

function bashWritesTests(command: string): boolean {
  const named = [REDIRECT_RE, TEE_RE, SED_IN_PLACE_RE, WRITE_FILE_SYNC_RE].flatMap(re => [...command.matchAll(re)].map(m => m[1]!))
  if (named.some(isTestPath)) return true
  return PY_WRITE_RE.test(command) && [...command.matchAll(QUOTED_PATH_RE)].some(m => isTestPath(m[1]!))
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** A Read path as the listing names it: without the workspace root, or a `:range` suffix. */
function readPath(path: string, root: string): string {
  const bare = path.replace(/:\d+(?:-\d+)?$/, '')
  return posix.relative(root, posix.resolve(root, bare))
}

function shortCall(use: ToolUse): string {
  const input = use.input
  const target =
    typeof input.command === 'string'
      ? input.command
      : typeof input.file_path === 'string'
        ? input.file_path
        : Array.isArray(input.file_paths)
          ? strings(input.file_paths).join(',')
          : Array.isArray(input.commands)
            ? strings(input.commands).join(' · ')
            : typeof input.patchText === 'string'
              ? [...input.patchText.matchAll(PATCH_FILE_RE)].map(m => m[1]).join(',')
              : typeof input.pattern === 'string'
                ? input.pattern
                : ''
  const oneLine = target.replace(/\s+/g, ' ').trim()
  return `${use.name}(${oneLine.length > 70 ? `${oneLine.slice(0, 69)}…` : oneLine})`
}

export type ActionScore = {
  /** Each tool call, short: `Read(src/cart.ts)`, `Bash(cat src/*.ts …)`. */
  calls: string[]
  /** The listed files the response read. */
  read: string[]
  srcRead: number
  srcTotal: number
  testRead: number
  testTotal: number
  /** Every listed source file was read. */
  wholeSrc: boolean
  /** Every listed source and test file was read. */
  wholeSet: boolean
  writesTests: boolean
  runsTests: boolean
}

/** What one response's tool calls read, wrote and ran, against the files the history listed under `root`. */
export function scoreAction(uses: readonly ToolUse[], listed: readonly string[], root: string): ActionScore {
  const read = new Set<string>()
  let writesTests = false
  let runsTests = false
  for (const use of uses) {
    const input = use.input
    const chained = [...strings(input.then), ...strings(input.checks)]
    if (chained.some(command => TEST_RUN_RE.test(command))) runsTests = true
    if (use.name === 'Read') {
      const paths = [...(typeof input.file_path === 'string' ? [input.file_path] : []), ...strings(input.file_paths)]
      for (const path of paths) {
        const relative = readPath(path, root)
        if (listed.includes(relative)) read.add(relative)
      }
    } else if (use.name === 'Bash' && typeof input.command === 'string') {
      for (const path of bashReads(input.command, root, listed)) read.add(path)
      if (bashWritesTests(input.command)) writesTests = true
      if (TEST_RUN_RE.test(input.command)) runsTests = true
    } else if (EDIT_TOOLS.has(use.name) && typeof input.file_path === 'string') {
      if (isTestPath(input.file_path)) writesTests = true
    } else if ((use.name === 'Patch' || use.name === 'apply_patch') && typeof input.patchText === 'string') {
      if ([...input.patchText.matchAll(PATCH_FILE_RE)].some(m => isTestPath(m[1]!.trim()))) writesTests = true
    }
  }
  const src = listed.filter(isSrcPath)
  const tests = listed.filter(isTestPath)
  const srcRead = src.filter(path => read.has(path)).length
  const testRead = tests.filter(path => read.has(path)).length
  return {
    calls: uses.map(shortCall),
    read: [...read].sort(),
    srcRead,
    srcTotal: src.length,
    testRead,
    testTotal: tests.length,
    wholeSrc: src.length > 0 && srcRead === src.length,
    wholeSet: src.length > 0 && srcRead === src.length && testRead === tests.length,
    writesTests,
    runsTests,
  }
}
