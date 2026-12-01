#!/usr/bin/env bun
// Two census rows for the Gemini addendum levers (team memory
// `gemini-addendum-levers`), both re-runnable on an A/B arm's transcripts:
//
//   1. The rule shape each Bash call would save. When the user picks "always
//      allow", `suggestionForExactCommand` (BashTool/bashPermissions/suggestions.ts)
//      saves a two-word prefix rule (`Bash(git commit:*)`) only when the second
//      token is subcommand-shaped, else the whole command — an exact rule that
//      never matches again. Every Bash `tool_use` in the corpus goes through the
//      real extractors and lands in one bucket:
//
//        prefix     heredoc | multiline | subcommand  — reusable
//        exact      single-word                      — nothing the model can do
//                   second-token (file, flag, path, URL, number) — same
//                   env-assignment   `FOO=1 go build …` (var not in SAFE_ENV_VARS)
//                   wrapper          `timeout 10 npm test`, `env X=1 cmd`, `nice -n 5 …`
//                   substitution     `echo $(git rev-parse HEAD)`, backticks, `${…}`
//
//      The last three are "fixable": a shape the model can choose away. The
//      `flagged` column is the injection validator's view (`COMMAND_SUBSTITUTION_PATTERNS`):
//      a flagged command needs a decision every time even when its prefix rule
//      matches. Decision rule for the lever: fixable below 5 % of all calls →
//      the bullet is not written.
//
//   2. Split edits. An edit run is a stretch of assistant messages whose tools
//      are only edits (Edit/Write/Patch/MultiEdit/NotebookEdit) and reads
//      (Read/Grep/Glob), closed by a human prompt or any other tool. A run is
//      "split" when it edits ≥2 files over ≥2 calls and no call touches two
//      files; "batchable" when, on top of that, every file had been Read earlier
//      in the session — the precondition of the batched-edits clause.
//
// Corpus: the token benches' walk (transcriptCorpus.ts), `--days=N` back, or
// `--transcripts=` for an A/B arm's files. Transcripts are DATA: the report
// holds aggregates and command heads, nothing else.
//
//   bun scripts/bench/tokens/addendum-lever-census.ts [--days=30] [--project=<slug>]
//        [--transcripts=<dir|file>,…] [--json] [--out=<file>]
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractPrefixBeforeHeredoc, getSimpleCommandPrefix } from 'src/tools/BashTool/bashPermissions/prefixes.js'
import { SAFE_ENV_VARS } from 'src/tools/BashTool/bashPermissions/wrappers.js'
import { COMMAND_SUBSTITUTION_PATTERNS } from 'src/tools/BashTool/bashSecurity/validators/injection.js'
import { projectDirs, transcriptFiles } from './transcriptCorpus.js'

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// 1. Rule shape
// ---------------------------------------------------------------------------

export type ExactReason = 'single-word' | 'second-token' | 'env-assignment' | 'wrapper' | 'substitution'
export type PrefixReason = 'heredoc' | 'multiline' | 'subcommand'
export type Shape = {
  shape: 'prefix' | 'exact'
  reason: ExactReason | PrefixReason
  /** A shape the model can choose away: env-assignment, wrapper, substitution. */
  fixable: boolean
  /** The injection validator flags the command: a decision every time regardless of the rule. */
  flagged: boolean
}

// Same regex as prefixes.ts; a local copy because that module keeps it private.
const ENV_VAR_ASSIGN_RE = /^[A-Za-z_]\w*=/
/** Binaries whose own argument, not a subcommand, is the second token. */
const WRAPPERS = new Set(['timeout', 'nice', 'nohup', 'time', 'env', 'stdbuf', 'sudo', 'doas', 'xargs', 'sh', 'bash', 'zsh', 'fish'])
const SUBSTITUTION_IN_TOKEN_RE = /\$\(|`|\$\{/

/** Mirrors `suggestionForExactCommand`'s three branches with the real extractors, then says why the fourth (exact) was taken. */
export function commandShape(command: string): Shape {
  const flagged = COMMAND_SUBSTITUTION_PATTERNS.some(p => p.pattern.test(command))
  if (extractPrefixBeforeHeredoc(command)) return { shape: 'prefix', reason: 'heredoc', fixable: false, flagged }
  const firstLine = command.split('\n')[0]?.trim()
  if (command.includes('\n') && firstLine) return { shape: 'prefix', reason: 'multiline', fixable: false, flagged }
  if (getSimpleCommandPrefix(command)) return { shape: 'prefix', reason: 'subcommand', fixable: false, flagged }

  const tokens = command.trim().split(/\s+/).filter(Boolean)
  let i = 0
  while (i < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[i]!)) {
    if (!SAFE_ENV_VARS.has(tokens[i]!.split('=')[0]!)) {
      return { shape: 'exact', reason: 'env-assignment', fixable: true, flagged }
    }
    i++
  }
  const first = tokens[i]
  const second = tokens[i + 1]
  if (!first || !second) return { shape: 'exact', reason: 'single-word', fixable: false, flagged }
  if (WRAPPERS.has(first)) return { shape: 'exact', reason: 'wrapper', fixable: true, flagged }
  if (SUBSTITUTION_IN_TOKEN_RE.test(second)) return { shape: 'exact', reason: 'substitution', fixable: true, flagged }
  return { shape: 'exact', reason: 'second-token', fixable: false, flagged }
}

export type ShapeCount = Record<ExactReason | PrefixReason, number> & { flagged: number; fixable: number; total: number }

export function emptyShapeCount(): ShapeCount {
  return {
    heredoc: 0,
    multiline: 0,
    subcommand: 0,
    'single-word': 0,
    'second-token': 0,
    'env-assignment': 0,
    wrapper: 0,
    substitution: 0,
    flagged: 0,
    fixable: 0,
    total: 0,
  }
}

const pct = (part: number, whole: number): string => (whole === 0 ? '  0.0%' : `${((100 * part) / whole).toFixed(1).padStart(5)}%`)

export function renderShapes(title: string, c: ShapeCount): string[] {
  const exact = c.total - c.heredoc - c.multiline - c.subcommand
  return [
    `${title}: ${c.total} Bash calls`,
    `  prefix rule   ${pct(c.total - exact, c.total)}  (subcommand ${c.subcommand}, heredoc ${c.heredoc}, multiline ${c.multiline})`,
    `  exact rule    ${pct(exact, c.total)}`,
    `    second-token  ${pct(c['second-token'], c.total)}  not fixable: file/flag/path/URL/number`,
    `    single-word   ${pct(c['single-word'], c.total)}  not fixable`,
    `    env-assignment ${pct(c['env-assignment'], c.total).trim().padStart(6)}  fixable`,
    `    wrapper       ${pct(c.wrapper, c.total).trim().padStart(6)}  fixable: timeout/env/nice/sudo…`,
    `    substitution  ${pct(c.substitution, c.total).trim().padStart(6)}  fixable: $() backtick \${} in the first two tokens`,
    `  fixable       ${pct(c.fixable, c.total)}  of all calls, ${pct(c.fixable, exact).trim()} of exact`,
    `  flagged       ${pct(c.flagged, c.total)}  injection validator: a decision every time`,
  ]
}

// ---------------------------------------------------------------------------
// 2. Split edits
// ---------------------------------------------------------------------------

const EDIT_TOOLS = new Set(['Edit', 'Write', 'Patch', 'MultiEdit', 'NotebookEdit'])
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob'])
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm

/** One assistant message: its model, the files it edited, the files it read, the Bash commands it ran, and whether it used any other tool. */
export type AssistantStep = { model: string; edits: string[]; reads: string[]; bash: string[]; other: boolean }

function filesOf(tool: string, input: Json): string[] {
  if (tool === 'Patch') {
    const patch = typeof input.patch === 'string' ? input.patch : ''
    return [...patch.matchAll(PATCH_FILE_RE)].map(m => m[1]!)
  }
  const one = [input.file_path, input.notebook_path].find(p => typeof p === 'string')
  const many = Array.isArray(input.file_paths) ? input.file_paths.filter((p): p is string => typeof p === 'string') : []
  return [...(one ? [one as string] : []), ...many]
}

/** The assistant steps of one transcript, in order; a `null` marks a human prompt (a user record with no tool_result). */
export function readSteps(lines: readonly string[]): Array<AssistantStep | null> {
  const steps: Array<AssistantStep | null> = []
  for (const line of lines) {
    if (!line.trim()) continue
    let parsed: Json
    try {
      parsed = JSON.parse(line) as Json
    } catch {
      continue
    }
    const message = parsed.message
    if (typeof message !== 'object' || message === null) continue
    const role = (message as Json).role
    const content = (message as Json).content
    if (role === 'user') {
      const blocks = Array.isArray(content) ? content : []
      if (!blocks.some(b => typeof b === 'object' && b !== null && (b as Json).type === 'tool_result')) steps.push(null)
      continue
    }
    if (role !== 'assistant' || !Array.isArray(content)) continue
    const step: AssistantStep = {
      model: typeof (message as Json).model === 'string' ? ((message as Json).model as string) : '',
      edits: [],
      reads: [],
      bash: [],
      other: false,
    }
    for (const block of content) {
      if (typeof block !== 'object' || block === null || (block as Json).type !== 'tool_use') continue
      const b = block as Json
      const tool = typeof b.name === 'string' ? b.name : ''
      const input = (b.input as Json) ?? {}
      if (EDIT_TOOLS.has(tool)) step.edits.push(...filesOf(tool, input))
      else if (READ_TOOLS.has(tool)) step.reads.push(...filesOf(tool, input))
      else if (tool === 'Bash' && typeof input.command === 'string') {
        step.bash.push(input.command)
        step.other = true
      } else step.other = true
    }
    steps.push(step)
  }
  return steps
}

export type EditRun = {
  model: string
  /** Edit calls in the run. */
  calls: number
  /** Distinct files edited. */
  files: number
  split: boolean
  batchable: boolean
}

export function editRuns(steps: readonly Array<AssistantStep | null>): EditRun[] {
  const runs: EditRun[] = []
  const readBefore = new Set<string>()
  let current: { model: string; calls: number; files: Set<string>; multi: boolean; unread: boolean } | null = null
  const close = (): void => {
    if (!current) return
    runs.push({
      model: current.model,
      calls: current.calls,
      files: current.files.size,
      split: current.calls >= 2 && current.files.size >= 2 && !current.multi,
      batchable: current.calls >= 2 && current.files.size >= 2 && !current.multi && !current.unread,
    })
    current = null
  }
  for (const step of steps) {
    if (step === null || step.other) {
      close()
      continue
    }
    // Reads count for the whole session, run open or not; within a step they come before its edits.
    for (const file of step.reads) readBefore.add(file)
    if (step.edits.length === 0) continue
    if (!current) current = { model: step.model, calls: 0, files: new Set(), multi: false, unread: false }
    current.calls += 1
    if (step.edits.length >= 2) current.multi = true
    for (const file of step.edits) {
      current.files.add(file)
      if (!readBefore.has(file)) current.unread = true
    }
  }
  close()
  return runs
}

export type RunCount = { runs: number; split: number; batchable: number }
const emptyRunCount = (): RunCount => ({ runs: 0, split: 0, batchable: 0 })

export function renderRuns(title: string, c: RunCount): string[] {
  return [
    `${title}: ${c.runs} edit runs`,
    `  split         ${pct(c.split, c.runs)}  ≥2 calls, ≥2 files, no call with two files`,
    `  batchable     ${pct(c.batchable, c.runs)}  split, and every file had been Read before its edit`,
  ]
}

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

/** claude | gemini | gpt | other — coarse, by the model id the assistant record carries. */
export function coarseFamily(model: string): string {
  if (/gemini/i.test(model)) return 'gemini'
  if (/claude/i.test(model)) return 'claude'
  if (/(?:^|\/)gpt-|(?:^|\/)o[1-9](?:-|$)|codex/i.test(model)) return 'gpt'
  return 'other'
}

function readLines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n')
  } catch {
    return []
  }
}

function expandTranscripts(spec: string): string[] {
  const out: string[] = []
  const walk = (p: string): void => {
    const stat = statSync(p, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isDirectory()) for (const name of readdirSync(p)) walk(join(p, name))
    else if (p.endsWith('.jsonl')) out.push(p)
  }
  for (const p of spec.split(',')) if (p) walk(p)
  return out
}

export type Census = {
  files: number
  shapes: ShapeCount
  shapesByFamily: Record<string, ShapeCount>
  runs: RunCount
  runsByFamily: Record<string, RunCount>
}

/** One pass per file: the same parsed steps feed both the Bash shapes (with their model) and the edit runs. */
export function runCensus(files: readonly string[]): Census {
  const shapes = emptyShapeCount()
  const shapesByFamily: Record<string, ShapeCount> = {}
  const runs = emptyRunCount()
  const runsByFamily: Record<string, RunCount> = {}
  const addShape = (count: ShapeCount, command: string): void => {
    const s = commandShape(command)
    count[s.reason] += 1
    count.total += 1
    if (s.fixable) count.fixable += 1
    if (s.flagged) count.flagged += 1
  }
  const addRun = (count: RunCount, r: EditRun): void => {
    count.runs += 1
    if (r.split) count.split += 1
    if (r.batchable) count.batchable += 1
  }
  for (const file of files) {
    const steps = readSteps(readLines(file))
    for (const step of steps) {
      if (step === null) continue
      const family = coarseFamily(step.model)
      const byFamily = (shapesByFamily[family] ??= emptyShapeCount())
      for (const command of step.bash) {
        addShape(shapes, command)
        addShape(byFamily, command)
      }
    }
    for (const r of editRuns(steps)) {
      addRun(runs, r)
      addRun((runsByFamily[coarseFamily(r.model)] ??= emptyRunCount()), r)
    }
  }
  return { files: files.length, shapes, shapesByFamily, runs, runsByFamily }
}

export function renderCensus(c: Census): string {
  const out = [`files: ${c.files}`, '', ...renderShapes('rule shape, all Bash calls', c.shapes), '', ...renderRuns('split edits, all families', c.runs)]
  const families = new Set([...Object.keys(c.shapesByFamily), ...Object.keys(c.runsByFamily)])
  if (families.size > 0) {
    out.push('', 'by model family')
    for (const f of [...families].sort()) {
      const s = c.shapesByFamily[f] ?? emptyShapeCount()
      const exact = s['single-word'] + s['second-token'] + s['env-assignment'] + s.wrapper + s.substitution
      out.push(`  ${f}: Bash calls ${s.total}, prefix ${pct(s.total - exact, s.total).trim()}, fixable ${pct(s.fixable, s.total).trim()}`)
      out.push(...renderRuns(`  ${f}`, c.runsByFamily[f] ?? emptyRunCount()).slice(1))
    }
  }
  return out.join('\n')
}

export function parseArgs(argv: readonly string[]): { days: number; project: string | null; transcripts: string | null; json: boolean; out: string | null } {
  const flag = (name: string): string | null => {
    const hit = argv.find(a => a.startsWith(`--${name}=`))
    return hit ? hit.slice(name.length + 3) : null
  }
  return {
    days: Number(flag('days') ?? 30),
    project: flag('project'),
    transcripts: flag('transcripts'),
    json: argv.includes('--json'),
    out: flag('out'),
  }
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  const files = args.transcripts
    ? expandTranscripts(args.transcripts)
    : transcriptFiles(projectDirs(args.project), args.days).map(t => t.path)
  const census = runCensus(files)
  if (args.out) writeFileSync(args.out, `${JSON.stringify(census, null, 2)}\n`)
  console.log(args.json ? JSON.stringify(census, null, 2) : renderCensus(census))
  if (args.out) console.error(`written to ${args.out}`)
}
