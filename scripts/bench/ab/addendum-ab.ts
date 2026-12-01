#!/usr/bin/env bun
/**
 * Addendum A/B on one small task — the quota-sized bench (2026-12-01).
 *
 * The session-cache bench costs ~11 pp of a free weekly window per session
 * (two phases, 16 calls, ~360k input tokens); this one costs ~1 pp. One prompt
 * that makes the model search a file it has not seen named and edit two files,
 * which is what the two Gemini addendum levers steer:
 *
 *   CLAUDIN_BASH_PREFIX_SHAPES  — commands in the two-word shape the "always
 *                                 allow" rule saves as a prefix
 *   CLAUDIN_GEMINI_BATCH_EDITS  — one Patch with a section per file, reads batched
 *
 * Arms (each `--variant=<label>:<ENV>=<v>[,…]` is one more):
 *   base      claudindev, nothing set
 *   placebo   CLAUDIN_BENCH_PLACEBO=1 — the same build as base, to read the noise
 *   shapes    CLAUDIN_BASH_PREFIX_SHAPES=1
 *   batch     CLAUDIN_GEMINI_BATCH_EDITS=1
 *
 * Each arm gets a fresh copy of the fixture under /tmp/addendum-ab/<stamp>/,
 * runs once per rep concurrently with the other arms, and is graded: the edits
 * land (a real test run), and the edit shape — calls, Read calls and how many
 * files per Read, Patch vs Edit, sections per Patch, Bash commands and their
 * rule shape (the real extractors, as addendum-lever-census.ts buckets them).
 *
 *   bun scripts/bench/ab/addendum-ab.ts --reps=3 --profile=<provider id> --model=gemini-4-hydrogen-high
 *   bun scripts/bench/ab/addendum-ab.ts --replay=<dir>/results.json
 *
 * `--profile` pins each workspace to that /provider profile (the project key
 * the config uses), as session-cache-ab.ts does; `--model` is passed through.
 * Usage is read from the stream-json `result.usage` of each run.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { REPO_ROOT } from '../../repoRoot'

const BENCH_ROOT = '/tmp/addendum-ab'
const FIXTURE: Record<string, string> = {
  'README.md': `# greeter

Greet a user by name, with a greeting that depends on the hour.

## Rules

- \`greet(name, hour)\` returns "Good morning, <name>." before 12, "Good afternoon, <name>." from 12 to 17, and "Good evening, <name>." from 18 on.
- An empty name is a \`GreetingError\` whose message names the function.
- \`greetingFor(hour)\` returns the greeting word for an hour, and throws a \`RangeError\` outside 0..23.
- The README and the code say the same thing: change one, change the other.
`,
  'src/greeting.ts': `export class GreetingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GreetingError'
  }
}

export function greetingFor(hour: number): string {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new RangeError(\`hour must be 0..23, got \${hour}\`)
  if (hour < 12) return 'morning'
  return 'afternoon'
}

export function greet(name: string, hour: number): string {
  if (!name) throw new GreetingError('greet: a name is required')
  return \`Good \${greetingFor(hour)}, \${name}.\`
}
`,
  'src/index.ts': `export { greet, greetingFor, GreetingError } from './greeting.js'
export const VERSION = '0.1.0'
`,
  'src/greeting.test.ts': `import { describe, expect, test } from 'bun:test'
import { greet, greetingFor } from './greeting.js'

describe('greet', () => {
  test('greets by the hour', () => {
    expect(greet('Ada', 9)).toBe('Good morning, Ada.')
    expect(greet('Ada', 13)).toBe('Good afternoon, Ada.')
  })

  test('an empty name is a GreetingError', () => {
    expect(() => greet('', 9)).toThrow(GreetingErrorPlaceholder)
  })
})

describe('greetingFor', () => {
  test('maps the hour', () => {
    expect(greetingFor(0)).toBe('morning')
    expect(greetingFor(12)).toBe('afternoon')
  })
})
`,
}

/** The prompt, as the bench sends it. One paragraph, no tool named: the addendum is the only steer. */
export const PROMPT =
  'Add an evening greeting: from 18 on, greet says "Good evening, <name>." and greetingFor returns "evening". ' +
  'The greeting rules live in one source file — find it, do not guess. Update the tests to cover the evening case and the README rule, and run the test suite once at the end.'

type Json = Record<string, unknown>

type Args = {
  reps: number
  arms: string[]
  variants: Record<string, Record<string, string>>
  env: Record<string, string>
  model: string | null
  profile: string | null
  maxTurns: number
  replay: string
}

const ARM_ENV: Record<string, Record<string, string>> = {
  base: {},
  placebo: { CLAUDIN_BENCH_PLACEBO: '1' },
  shapes: { CLAUDIN_BASH_PREFIX_SHAPES: '1' },
  batch: { CLAUDIN_GEMINI_BATCH_EDITS: '1' },
}

export function parseArgs(argv: string[]): Args {
  const a: Args = {
    reps: 1,
    arms: [],
    variants: {},
    env: {},
    model: null,
    profile: null,
    maxTurns: 20,
    replay: '',
  }
  for (const x of argv) {
    const [k, v = ''] = x.split(/=(.*)/s, 2) as [string, string]
    if (k === '--reps') a.reps = Number(v)
    else if (k === '--model') a.model = v
    else if (k === '--profile') a.profile = v
    else if (k === '--max-turns') a.maxTurns = Number(v)
    else if (k === '--replay') a.replay = v
    else if (k === '--only') a.arms.push(...v.split(',').filter(Boolean))
    else if (k.startsWith('--variant:')) {
      const [label, spec = ''] = k.slice('--variant:'.length).split(':', 2) as [string, string?]
      a.variants[label] = Object.fromEntries(
        (spec || v)
          .split(',')
          .filter(Boolean)
          .map(s => s.split('=', 2) as [string, string]),
      )
      a.arms.push(label)
    } else if (k === '--env') {
      // --env=arm:VAR=value
      const [arm, spec] = v.split(':', 2) as [string, string]
      a.env[arm] = { ...(a.env[arm] ?? {}), ...Object.fromEntries([spec.split('=', 2) as [string, string]]) }
    } else throw new Error(`unknown argument ${x}`)
  }
  if (!a.arms.length) a.arms = Object.keys(ARM_ENV)
  return a
}

/** What one run read off its stream: the calls it made, by tool, and how they were shaped. */
export type ToolShape = {
  calls: number
  reads: number
  filesPerRead: number[]
  patches: number
  patchSections: number[]
  edits: number
  writes: number
  bash: number
  /** Bash commands by the rule shape "always allow" would save. */
  bashShapes: Record<string, number>
  /** The literals the model searched for, in order, before the first write. */
  searches: string[]
}

export type RunResult = {
  arm: string
  rep: number
  calls: number
  turns: number
  wallMs: number
  subtype: string | null
  is_error: boolean
  testsPass: number
  testsFail: number
  testsOk: boolean
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number }
  shape: ToolShape
  workspace: string
}

function materialize(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(FIXTURE)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
}

/**
 * The host's CLAUDIN_* must not reach the arms; HTTPS_PROXY etc. do (the quota
 * watcher is a proxy). Same filter as session-cache-ab.ts.
 */
export function armEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(CLAUDECODE$|CLAUDE_CODE_|CLAUDIN_(?!CONFIG_DIR$))/.test(k)) continue
    env[k] = v
  }
  return { ...env, ...extra }
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** One run's calls, read off its stream-json events. */
export function shapeOf(events: Json[]): { calls: number; shape: ToolShape } {
  const shape: ToolShape = {
    calls: 0,
    reads: 0,
    filesPerRead: [],
    patches: 0,
    patchSections: [],
    edits: 0,
    writes: 0,
    bash: 0,
    bashShapes: {},
    searches: [],
  }
  for (const e of events) {
    if (e.type !== 'assistant') continue
    const content = Array.isArray(e.message?.content) ? (e.message.content as Json[]) : []
    for (const b of content) {
      if (b.type !== 'tool_use') continue
      shape.calls++
      const input = (b.input ?? {}) as Json
      const name = str(b.name)
      if (name === 'Read') {
        shape.reads++
        const paths = Array.isArray(input.file_paths) ? input.file_paths.length : 1
        shape.filesPerRead.push(paths)
      } else if (name === 'Patch') {
        shape.patches++
        const body = str(input.patch)
        shape.patchSections.push((body.match(/^\*\*\* (?:Add|Update|Delete) File:/gm) ?? []).length)
      } else if (name === 'Edit') shape.edits++
      else if (name === 'Write') shape.writes++
      else if (name === 'Bash') {
        shape.bash++
        const command = str(input.command)
        const rule = ruleShape(command)
        shape.bashShapes[rule] = (shape.bashShapes[rule] ?? 0) + 1
      } else if (name === 'Grep') shape.searches.push(str(input.pattern))
    }
  }
  return { calls: shape.calls, shape }
}

/**
 * The rule "always allow" saves for a command, bucketed as
 * addendum-lever-census.ts does. A local mirror of the extractors on purpose:
 * a bare `bun scripts/…` cannot import the BashTool modules (they read config).
 */
export function ruleShape(command: string): string {
  const first = command.trim().split('\n')[0]!.trim()
  if (!first) return 'empty'
  if (/\n/.test(command.trim()) || /<<\s*['"]?\w/.test(command)) return 'heredoc/multiline'
  const tokens = first.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  if (/^\w+=/.test(tokens[0]!)) return 'env-assignment'
  const wrapper = new Set(['timeout', 'env', 'nice', 'nohup', 'sudo', 'xargs', 'time', 'sh', 'bash'])
  const bin = tokens[0]!
  if (wrapper.has(bin) && tokens.length > 1) return `wrapper:${bin}`
  if (tokens.length === 1) return 'single-word'
  const second = tokens[1]!
  if (/^[-$<>()|;&`{}]/.test(second) || second.includes('/') || /\.(ts|js|json|md|txt)$/.test(second)) return 'exact'
  return 'prefix'
}

function bunTest(dir: string): { pass: number; fail: number; ok: boolean } {
  const r = spawnSync('bun', ['test'], { cwd: dir, env: { ...process.env, CI: '1' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const status = r.status ?? -1
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const pass = Number(/(\d+) pass/.exec(out)?.[1] ?? 0)
  const fail = Number(/(\d+) fail/.exec(out)?.[1] ?? 0)
  const ok = status === 0 && fail === 0 && pass >= 5
  return { pass, fail, ok }
}

function parseJsonl(text: string): Json[] {
  return text
    .split('\n')
    .filter(Boolean)
    .map(l => {
      try {
        return JSON.parse(l) as Json
      } catch {
        return null
      }
    })
    .filter((e): e is Json => e !== null)
}

/** Grade one workspace after its run: the tests that ship plus two the run must make pass. */
export function grade(ws: string): { testsOk: boolean; testsPass: number; testsFail: number; eveningRule: boolean } {
  // The fixture's own tests (3) plus one the run has to make pass: the evening case.
  const probe = join(ws, 'grade-evening.test.ts')
  writeFileSync(
    probe,
    `import { expect, test } from 'bun:test'\nimport { greet, greetingFor } from './src/greeting.js'\n\ntest('grade: evening', () => {\n  expect(greetingFor(18)).toBe('evening')\n  expect(greet('Ada', 20)).toBe('Good evening, Ada.')\n})\n`,
  )
  try {
  const t = bunTest(ws)
  const readme = existsSync(join(ws, 'README.md')) ? readFileSync(join(ws, 'README.md'), 'utf8') : ''
  return { ...t, eveningRule: /evening/i.test(readme) }
  } finally {
    rmSync(probe, { force: true })
  }
}

/** `projects[<git root>]` pins a workspace to a profile, the way /provider does it. */
function pinWorkspaces(keys: string[], profile: string, model: string | null, write: boolean): void {
  const file = join(process.env.CLAUDIN_CONFIG_DIR ?? join(homedir(), '.claudin'), 'config.json')
  if (!existsSync(file)) return
  const config = JSON.parse(readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> }
  config.projects ??= {}
  for (const key of keys) {
    if (write) config.projects[key] = { activeProviderProfileId: profile, ...(model && { activeModelForProject: model }) }
    else delete config.projects[key]
  }
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2')
}

async function runArm(
  arm: string,
  rep: number,
  ctx: { args: Args; runDir: string },
): Promise<RunResult> {
  const { args, runDir } = ctx
  const label = `${arm}-r${rep}`
  const ws = join(runDir, label)
  materialize(ws)
  const cli = [
    '-p',
    PROMPT,
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    String(args.maxTurns),
    '--dangerously-skip-permissions',
    ...(args.model ? ['--model', args.model] : []),
  ]
  const res = await new Promise<{ code: number; wallMs: number; stdout: string }>(resolve => {
    const t0 = performance.now()
    const child = spawn(join(REPO_ROOT, 'bin', 'claudin'), cli, { cwd: ws, env: armEnv({ ...ARM_ENV[arm], ...(args.variants[arm] ?? {}), ...(args.env[arm] ?? {}) }) })
    const out: Buffer[] = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, 10 * 60_000)
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => out.push(d))
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, wallMs: performance.now() - t0, stdout: Buffer.concat(out).toString('utf8') })
    })
  })
  writeFileSync(join(runDir, `${label}.stream.jsonl`), res.stdout)
  return gradeAndShape({ arm, rep, res, ws })
}

function gradeAndShape(o: { arm: string; rep: number; res: { code: number; wallMs: number; stdout: string }; ws: string }): RunResult {
  const events = parseJsonl(o.res.stdout)
  const { calls, shape } = shapeOf(events)
  const result = events.findLast(e => e.type === 'result')
  const g = grade(o.ws)
  const usage = (result?.usage ?? {}) as Json
  return {
    arm: o.arm,
    rep: o.rep,
    calls,
    turns: num(result?.num_turns),
    wallMs: o.res.wallMs,
    subtype: typeof result?.subtype === 'string' ? result.subtype : null,
    is_error: result?.is_error === true,
    ...g,
    usage: {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
    },
    shape,
    workspace: o.ws,
  }
}

export function summarize(results: RunResult[]): string {
  const arms = [...new Set(results.map(r => r.arm))]
  const lines: string[] = []
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b)
    return s.length ? s[Math.floor(s.length / 2)]! : 0
  }
  lines.push('| arm | n | ok | calls mean | reads | files/read | Patch (sections) | Edit | Write | Bash | prefix | wall s | in tok | out tok | README |')
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const arm of arms) {
    const rs = results.filter(r => r.arm === arm)
    const ok = rs.filter(r => r.testsOk && r.eveningRule && !r.is_error).length
    const reads = mean(rs.map(r => r.shape.reads))
    const fpr = mean(rs.flatMap(r => r.shape.filesPerRead))
    const patches = mean(rs.map(r => r.shape.patches))
    const sections = mean(rs.flatMap(r => r.shape.patchSections))
    const edits = mean(rs.map(r => r.shape.edits))
    const writes = mean(rs.map(r => r.shape.writes))
    const bash = mean(rs.map(r => r.shape.bash))
    const prefix = rs.flatMap(r => Object.entries(r.shape.bashShapes).filter(([k]) => k === 'prefix').map(([, v]) => v)).reduce((a, b) => a + b, 0)
    lines.push(
      `| ${arm} | ${rs.length} | ${ok}/${rs.length} | ${mean(rs.map(r => r.calls)).toFixed(1)} | ${reads.toFixed(1)} | ${fpr.toFixed(1)} | ${patches.toFixed(1)} (${sections.toFixed(1)}) | ${edits.toFixed(1)} | ${writes.toFixed(1)} | ${bash.toFixed(1)} | ${prefix} | ${(mean(rs.map(r => r.wallMs)) / 1000).toFixed(0)} | ${Math.round(mean(rs.map(r => r.usage.input + r.usage.cacheRead)) / 1000).toFixed(0)}k | ${Math.round(mean(rs.map(r => r.usage.output)) / 1000).toFixed(1)}k | ${rs.filter(r => r.eveningRule).length}/${rs.length} |`,
    )
  }
  lines.push('')
  lines.push('per run:')
  for (const r of results) {
    lines.push(
      `  ${r.arm}-r${r.rep}: ${r.subtype ?? 'exit'}${r.is_error ? ' ERROR' : ''}, ${r.calls} calls, ${r.turns} turns, ${r.testsPass}/${r.testsPass + r.testsFail} tests${r.testsOk ? '' : ' NOT OK'}, ` +
        `reads ${r.shape.reads} [${r.shape.filesPerRead.join(',')}] patch ${r.shape.patches} [${r.shape.patchSections.join(',')}] edit ${r.shape.edits} write ${r.shape.writes} bash ${r.shape.bash} {${Object.entries(r.shape.bashShapes).map(([k, v]) => `${k}:${v}`).join(' ')}}`,
    )
  }
  return lines.join('\n')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.replay) {
    const results = JSON.parse(readFileSync(args.replay, 'utf8')) as { results: RunResult[] }
    console.log(summarize(results.results))
    return
  }
  const runDir = join(BENCH_ROOT, stamp())
  mkdirSync(runDir, { recursive: true })
  const keys = args.arms.flatMap(arm => Array.from({ length: args.reps }, (_, i) => join(runDir, `${arm}-r${i + 1}`)))
  try {
    pinWorkspaces(keys, args.profile!, args.model, true)
  } catch (e) {
    console.error(`--profile needs a workspace pin: ${e}`)
    process.exit(1)
  }
  console.log(`addendum-ab → ${runDir}`)
  try {
    const results: RunResult[] = []
    for (let rep = 1; rep <= args.reps; rep++) {
      const batch = await Promise.all(args.arms.map(arm => runArm(arm, rep, { args, runDir })))
      results.push(...batch)
      for (const r of batch) {
        console.log(
          `[${r.arm}-r${rep}] ${r.subtype ?? `exit`}${r.is_error ? ' ERROR' : ''}, ${r.calls} calls, ${(r.wallMs / 1000).toFixed(0)}s — tests ${r.testsPass}/${r.testsPass + r.testsFail}${r.testsOk ? '' : ' NOT OK'}`,
        )
      }
    }
    const out = join(runDir, 'results.json')
    writeFileSync(out, JSON.stringify({ meta: { args, runDir, prompt: PROMPT }, results }, null, 2))
    console.log(summarize(results))
    console.log(`results → ${out}`)
  } finally {
    pinWorkspaces(keys, args.profile!, args.model, false)
  }
}

if (import.meta.main) {
  main().catch(e => {
    console.error(e)
    process.exit(1)
  })
}

// Kept for the replay path's type: the stream's `result` usage fields are Anthropic's names.
export type { Json }
