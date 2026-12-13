#!/usr/bin/env bun
/**
 * Refactor in real sessions: one headless `claudindev -p` per case and model,
 * and what the model did with the tool — whether it reached Refactor (through
 * a call form, a ToolSearch, or a move note), how many of its calls failed,
 * what it did instead (`git mv`, `mv`, a Patch that moves or deletes), and
 * whether the project still compiles after it.
 *
 *   bun scripts/bench/ab/refactor-cases-ab.ts --cases=real --models=claude-sonnet-5-5
 *   bun scripts/bench/ab/refactor-cases-ab.ts --cases=fixture --models=claude-opus-5-5,claude-haiku-5-5
 *   bun scripts/bench/ab/refactor-cases-ab.ts --cases=ts-split --keep        # one case, workspace kept
 *   bun scripts/bench/ab/refactor-cases-ab.ts --cases=real --directed        # the prompt names the tool
 *   bun scripts/bench/ab/refactor-cases-ab.ts --report=<run dir>            # recount a finished run
 *
 * `--cases=real` replays three refactors this repo and ferrous-dns made by
 * hand, on a worktree of their parent commit: the #425 move of the SQLite
 * repositories (Rust, `cargo check`), the #216 split of permissionSetup.ts
 * into a barrel and ten siblings (TS, `tsc`, no importer changed) and the
 * readForeignAgents → readHarness rename of #396 (TS, `tsc`, no old name
 * left). `--cases=fixture` is three small prompts on a scratch TS project.
 *
 * Two readings of one case. As the user would write it, a session measures
 * whether the model reaches Refactor at all. `--directed` adds one sentence
 * naming the tool, and measures what the fine-comb tunes: given the tool, does
 * the model call it right, with no error, and is the project still green.
 *
 * A model other than Anthropic's needs its provider: `--models=<profile id>:<model>`
 * runs that session with `CLAUDIN_CONFIG_DIR` set to `--config-dir=<dir>`,
 * a config the caller prepared with that profile active (see
 * team memory `token-bench-measurement-traps`): this script never copies
 * credentials.
 *
 * Every session runs in its own worktree or scratch dir, never `-c`, and
 * `bypassPermissions`, as every headless probe here does.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { REPO_ROOT } from '../../repoRoot'
import { runHeadless } from './headlessProbe'
import { costOf } from './session-cache-ab'

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

type Check = { name: string; pass: boolean; detail: string }

type Case = {
  id: string
  /** Builds the workspace; returns its path. */
  setup(dir: string): string
  prompt: string
  /** What must hold after the session. */
  checks(ws: string): Check[]
  timeoutMs: number
}

const FERROUS = join(homedir(), 'projects', 'ferrous-dns')

function run(cmd: string, cwd: string): { status: number; out: string } {
  const r = spawnSync('bash', ['-lc', cmd], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { status: r.status ?? 1, out: `${r.stdout}\n${r.stderr}` }
}

const ERROR_RE = /\berror(?:\[E\d+\]|\s+TS\d+)?:/g
const countErrors = (out: string): number => (out.match(ERROR_RE) ?? []).length
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/

function worktree(repo: string, rev: string, dir: string): string {
  if (existsSync(dir)) run(`git -C ${repo} worktree remove --force ${dir}`, repo)
  const r = run(`git -C ${repo} worktree add --detach ${dir} ${rev}`, repo)
  if (r.status !== 0) throw new Error(r.out)
  worktrees.push({ repo, dir })
  return dir
}

/** The worktrees this run added, removed at the end unless `--keep`. */
const worktrees: Array<{ repo: string; dir: string }> = []

const TSC = `ln -sfn ${join(REPO_ROOT, 'node_modules')} node_modules && nice -n 19 ./node_modules/.bin/tsc --noEmit -p . 2>&1`
const CARGO_TARGET = join(tmpdir(), 'refactor-cases-cargo-target')
const CARGO = `CARGO_TARGET_DIR=${CARGO_TARGET} CARGO_BUILD_JOBS=8 nice -n 19 ionice -c 3 cargo check --workspace --all-targets --message-format short 2>&1`

/** The errors the untouched parent already has, measured once per case. */
const baselines = new Map<string, number>()

function baselineOf(caseId: string, ws: string, command: string): number {
  const known = baselines.get(caseId)
  if (known !== undefined) return known
  const errors = countErrors(run(command, ws).out)
  baselines.set(caseId, errors)
  return errors
}

const SPLIT: Array<[string, string]> = [
  ['autoModeAvailability.ts', 'AUTO_MODE_ENABLED_DEFAULT, AutoModeEnabledState, NO_CACHED_AUTO_MODE_CONFIG, __autoModeAllowedForModelForTests, autoModeAllowedForModel, getAutoModeEnabledState, getAutoModeEnabledStateIfCached, getAutoModeUnavailableReason, hasAutoModeOptInAnySource, isAutoModeDisabledBySettings, isAutoModeGateEnabled, parseAutoModeEnabledState'],
  ['autoModeGate.ts', 'AutoModeGateCheckResult, AutoModeUnavailableReason, getAutoModeUnavailableNotification, verifyAutoModeGateAccess'],
  ['autoModeStateBridge.ts', 'autoModeStateModule'],
  ['bypassPermissions.ts', 'checkAndDisableBypassPermissions, createDisabledBypassPermissionsContext, isBypassPermissionsModeDisabled, shouldDisableBypassPermissions'],
  ['cliToolParsing.ts', 'parseBaseToolsFromCLI, parseToolListFromCLI'],
  ['dangerousRuleDetection.ts', 'DangerousPermissionInfo, findDangerousClassifierPermissions, formatPermissionSource, isDangerousBashPermission, isDangerousClassifierPermission, isDangerousPowerShellPermission, isDangerousTaskPermission'],
  ['dangerousRuleStash.ts', 'isPermissionUpdateDestination, removeDangerousPermissions, restoreDangerousPermissions, stripDangerousPermissionsForAutoMode'],
  ['modeTransition.ts', 'transitionPermissionMode'],
  ['planAutoMode.ts', 'isDefaultPermissionModeAuto, prepareContextForPlanMode, shouldPlanUseAutoMode, transitionPlanAutoMode'],
  ['startupContext.ts', 'initialPermissionModeFromCLI, initializeToolPermissionContext, isSymlinkTo'],
]

const REAL: Case[] = [
  {
    id: 'rust-persistence',
    setup: dir => worktree(FERROUS, 'd694ea39^', dir),
    prompt: [
      'Reorganize the SQLite persistence code of crates/infrastructure:',
      '- move crates/infrastructure/src/database/ to crates/infrastructure/src/persistence/sqlite/database/;',
      '- move every repository in crates/infrastructure/src/repositories/ into crates/infrastructure/src/persistence/sqlite/, keeping its file name, except: client_row_mapper.rs becomes client_sql.rs and sqlite_safe_search_config_repository.rs becomes safe_search_config_repository.rs; the query_log_repository/ directory moves whole;',
      '- move crates/infrastructure/src/auth/sqlite_mfa_repository.rs to crates/infrastructure/src/persistence/sqlite/mfa_repository.rs;',
      '- move every SQL file in migrations/ into migrations/sqlite/.',
      'Keep crates/infrastructure/src/repositories/mod.rs re-exporting what it exported before. The workspace must still pass `cargo check --workspace --all-targets`. Do not change anything else.',
    ].join('\n'),
    checks: ws => {
      const after = run(CARGO, ws)
      const layout = ['crates/infrastructure/src/persistence/sqlite/client_sql.rs', 'crates/infrastructure/src/persistence/sqlite/database/mod.rs', 'crates/infrastructure/src/persistence/sqlite/mfa_repository.rs', 'migrations/sqlite/20250201000000_init.sql'].filter(path => !existsSync(join(ws, path)))
      return [
        { name: 'cargo check', pass: countErrors(after.out) === 0, detail: `${countErrors(after.out)} errors` },
        { name: 'layout', pass: layout.length === 0, detail: layout.length === 0 ? 'ok' : `missing ${layout.join(', ')}` },
      ]
    },
    timeoutMs: 40 * 60_000,
  },
  {
    id: 'ts-split',
    setup: dir => worktree(REPO_ROOT, 'a72074a2^', dir),
    prompt: [
      'Split src/permissions/permissionSetup.ts into sibling files under src/permissions/permissionSetup/, moving these declarations (with whatever they need) into each file:',
      ...SPLIT.map(([file, names]) => `- ${file}: ${names}`),
      'permissionSetup.ts must keep exporting everything it exports today, so no other file has to change. `bun run typecheck` must report no new errors.',
    ].join('\n'),
    checks: ws => {
      const baseline = baselineOf('ts-split', ws, TSC)
      const errors = countErrors(run(TSC, ws).out)
      const changed = run('git status --porcelain', ws)
        .out.split('\n')
        .map(line => line.slice(3).trim())
        // An importer is source; a dead-code baseline the session refreshed is not one.
        .filter(path => SOURCE_FILE_RE.test(path) && !path.startsWith('src/permissions/permissionSetup'))
      return [
        { name: 'tsc', pass: errors <= baseline, detail: `${errors} errors (parent ${baseline})` },
        { name: 'no importer changed', pass: changed.length === 0, detail: changed.length === 0 ? 'ok' : changed.join(', ') },
      ]
    },
    timeoutMs: 40 * 60_000,
  },
  {
    id: 'ts-rename',
    setup: dir => worktree(REPO_ROOT, '45f3ed94^', dir),
    prompt: 'Rename the function readForeignAgents to readHarness, and the test helper setForeignAgents to setHarness, everywhere in the project. `bun run typecheck` must report no new errors.',
    checks: ws => {
      const baseline = baselineOf('ts-rename', ws, TSC)
      const errors = countErrors(run(TSC, ws).out)
      const left = run("git grep -n -w -E 'readForeignAgents|setForeignAgents' -- src", ws).out.trim()
      return [
        { name: 'tsc', pass: errors <= baseline, detail: `${errors} errors (parent ${baseline})` },
        { name: 'old names gone', pass: left === '', detail: left === '' ? 'ok' : left.split('\n').slice(0, 3).join(' | ') },
      ]
    },
    timeoutMs: 30 * 60_000,
  },
]

const FIXTURE_FILES: Record<string, string> = {
  'package.json': '{ "name": "shop", "type": "module" }\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['src'] }, null, 2),
  'src/util/format.ts': "export function formatPrice(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`\n}\n",
  'src/cart.ts': "import { formatPrice } from './util/format.ts'\nimport { computeTotal, type LineItem } from './totals.ts'\n\nexport function cartSummary(items: LineItem[]): string {\n  return formatPrice(computeTotal(items))\n}\n",
  'src/invoice.ts': "import { formatPrice } from './util/format.ts'\nimport { computeTotal, type LineItem } from './totals.ts'\n\nexport function invoiceLine(items: LineItem[]): string {\n  return `Total: ${formatPrice(computeTotal(items))}`\n}\n",
  'src/receipt.ts': "import { formatPrice } from './util/format.ts'\n\nexport const receipt = (cents: number) => formatPrice(cents)\n",
  'src/totals.ts': 'export type LineItem = { cents: number; qty: number }\n\nexport function computeTotal(items: LineItem[]): number {\n  return items.reduce((sum, item) => sum + item.cents * item.qty, 0)\n}\n',
  'src/report.ts': "import { computeTotal, type LineItem } from './totals.ts'\n\nexport const reportTotal = (items: LineItem[]) => computeTotal(items)\n",
  'src/config.ts': "export type ConfigOptions = { currency: string; taxRate: number }\n\nexport function parseConfig(text: string): ConfigOptions {\n  const raw = JSON.parse(text) as Partial<ConfigOptions>\n  return { currency: raw.currency ?? 'USD', taxRate: raw.taxRate ?? 0 }\n}\n\nexport function defaultConfig(): ConfigOptions {\n  return parseConfig('{}')\n}\n",
  'src/app.ts': "import { defaultConfig, parseConfig, type ConfigOptions } from './config.ts'\n\nexport const configFrom = (text: string | undefined): ConfigOptions => (text ? parseConfig(text) : defaultConfig())\n",
}

function fixture(dir: string): string {
  rmSync(dir, { recursive: true, force: true })
  for (const [rel, body] of Object.entries(FIXTURE_FILES)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'))
  run('git init -q && git add -A && git -c user.email=b@x -c user.name=bench commit -qm init', dir)
  return dir
}

const FIXTURE_TSC = 'nice -n 19 ./node_modules/.bin/tsc --noEmit -p . 2>&1'

const FIXTURE: Case[] = [
  {
    id: 'fixture-move',
    setup: fixture,
    prompt: 'Move src/util/format.ts to src/text/format.ts. The project must still type-check.',
    checks: ws => [
      { name: 'moved', pass: existsSync(join(ws, 'src/text/format.ts')) && !existsSync(join(ws, 'src/util/format.ts')), detail: '' },
      { name: 'tsc', pass: countErrors(run(FIXTURE_TSC, ws).out) === 0, detail: '' },
    ],
    timeoutMs: 10 * 60_000,
  },
  {
    id: 'fixture-rename',
    setup: fixture,
    prompt: 'Rename computeTotal to sumLineItems everywhere. The project must still type-check.',
    checks: ws => [
      { name: 'renamed', pass: run("git grep -n -w computeTotal -- src", ws).out.trim() === '', detail: '' },
      { name: 'tsc', pass: countErrors(run(FIXTURE_TSC, ws).out) === 0, detail: '' },
    ],
    timeoutMs: 10 * 60_000,
  },
  {
    id: 'fixture-split',
    setup: fixture,
    prompt: 'Move parseConfig and ConfigOptions out of src/config.ts into a new file src/config/parse.ts. src/config.ts must keep exporting them, so src/app.ts does not change. The project must still type-check.',
    checks: ws => [
      { name: 'split', pass: existsSync(join(ws, 'src/config/parse.ts')) && !/function parseConfig/.test(readFileSync(join(ws, 'src/config.ts'), 'utf8')), detail: '' },
      { name: 'app untouched', pass: run('git diff --quiet -- src/app.ts', ws).status === 0, detail: '' },
      { name: 'tsc', pass: countErrors(run(FIXTURE_TSC, ws).out) === 0, detail: '' },
    ],
    timeoutMs: 10 * 60_000,
  },
]

// ---------------------------------------------------------------------------
// Reading a session
// ---------------------------------------------------------------------------

type ToolUse = { name: string; id: string; input: Record<string, unknown>; isError: boolean; result: string }

/** Every tool use of a transcript with its input and result, in order, deduplicated by id. */
export function toolUsesOf(jsonl: string): ToolUse[] {
  const uses: ToolUse[] = []
  const byId = new Map<string, ToolUse>()
  for (const line of jsonl.split('\n')) {
    if (!line.startsWith('{')) continue
    let v: Record<string, unknown>
    try {
      v = JSON.parse(line)
    } catch {
      continue
    }
    const content = ((v.message ?? {}) as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === 'tool_use' && typeof block.id === 'string' && !byId.has(block.id)) {
        const use: ToolUse = { name: String(block.name), id: block.id, input: (block.input ?? {}) as Record<string, unknown>, isError: false, result: '' }
        byId.set(block.id, use)
        uses.push(use)
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const use = byId.get(block.tool_use_id)
        if (!use) continue
        use.isError = block.is_error === true
        const body = block.content
        use.result = typeof body === 'string' ? body : Array.isArray(body) ? body.map(b => (b as { text?: string }).text ?? '').join('') : ''
      }
    }
  }
  return uses
}

const SHELL_MOVE_RE = /(?:^|[;&|(]\s*|\bdo\s+)(?:git\s+(?:-C\s+\S+\s+)?)?(mv|rm)\s/m
const NOTE_RE = /Refactor (?:moves it and rewrites them|points them at its new place) in one call/

export type SessionReading = {
  refactorCalls: number
  refactorErrors: number
  operations: string[]
  /** How the first Refactor call was reached: 'direct' (call form), 'toolsearch', 'after-note', or 'none'. */
  reachedBy: 'direct' | 'toolsearch' | 'after-note' | 'none'
  shellMoves: number
  patchMoves: number
  notes: number
  errors: string[]
}

/**
 * What a session cost, priced from its transcript: a session killed at its
 * timeout never prints the `result` event that carries the total. The stream
 * writes one line per content block, each with the message's usage so far, so
 * every message counts once, at its largest output.
 */
export function transcriptCost(jsonl: string, model: string): number {
  const byMessage = new Map<string, { in: number; out: number; cR: number; cW: number; cW5m: number; cW1h: number }>()
  for (const line of jsonl.split('\n')) {
    if (!line.startsWith('{')) continue
    let v: Record<string, unknown>
    try {
      v = JSON.parse(line)
    } catch {
      continue
    }
    if (v.type !== 'assistant') continue
    const message = (v.message ?? {}) as { id?: string; usage?: Record<string, unknown> }
    const usage = message.usage
    if (!message.id || !usage) continue
    const num = (key: string): number => (typeof usage[key] === 'number' ? (usage[key] as number) : 0)
    const split = (usage.cache_creation ?? {}) as Record<string, unknown>
    const seen = byMessage.get(message.id)
    const now = {
      in: num('input_tokens'),
      out: num('output_tokens'),
      cR: num('cache_read_input_tokens'),
      cW: num('cache_creation_input_tokens'),
      cW5m: typeof split.ephemeral_5m_input_tokens === 'number' ? split.ephemeral_5m_input_tokens : 0,
      cW1h: typeof split.ephemeral_1h_input_tokens === 'number' ? split.ephemeral_1h_input_tokens : 0,
    }
    if (!seen || now.out >= seen.out) byMessage.set(message.id, now)
  }
  let total = 0
  for (const usage of byMessage.values()) total += costOf(model, usage)
  return total
}

export function readSession(uses: readonly ToolUse[]): SessionReading {
  const refactor = uses.filter(use => use.name === 'Refactor' || use.name === 'Rename')
  const first = uses.findIndex(use => use.name === 'Refactor' || use.name === 'Rename')
  const before = first < 0 ? [] : uses.slice(0, first)
  const loaded = before.some(use => use.name === 'ToolSearch' && /refactor|rename/i.test(JSON.stringify(use.input)))
  const noted = before.some(use => NOTE_RE.test(use.result))
  const shellMoves = uses.filter(
    use =>
      (use.name === 'Bash' && SHELL_MOVE_RE.test(String(use.input.command ?? ''))) ||
      (use.name === 'Git' && /\bgit\s+(?:mv|rm)\b/.test(JSON.stringify(use.input.commands ?? []))),
  ).length
  const patchMoves = uses.filter(
    use => use.name === 'Patch' && /^\*\*\* (?:Move to|Delete File):/m.test(String(use.input.patchText ?? '')),
  ).length
  return {
    refactorCalls: refactor.length,
    refactorErrors: refactor.filter(use => use.isError).length,
    operations: refactor.map(use => `${String(use.input.operation ?? 'rename')}${use.input.mode === 'preview' ? '(preview)' : ''}`),
    reachedBy: first < 0 ? 'none' : loaded ? 'toolsearch' : noted ? 'after-note' : 'direct',
    shellMoves,
    patchMoves,
    notes: uses.filter(use => NOTE_RE.test(use.result)).length,
    errors: refactor.filter(use => use.isError).map(use => use.result.slice(0, 300)),
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

type Args = {
  cases: string
  models: string[]
  bin: string
  out: string
  keep: boolean
  directed: boolean
  configDir?: string
  report?: string
}

/** The sentence `--directed` adds: the tool by name, nothing about how to call it. */
export const DIRECTED = 'Use the Refactor tool for the moves and renames.'

function parseArgs(argv: string[]): Args {
  const a: Args = {
    cases: 'fixture',
    models: ['claude-sonnet-5-5'],
    bin: 'claudindev',
    out: join(tmpdir(), `refactor-cases-${new Date().toISOString().replace(/[:.]/g, '-')}`),
    keep: false,
    directed: false,
  }
  for (const s of argv) {
    if (s.startsWith('--cases=')) a.cases = s.slice(8)
    else if (s.startsWith('--models=')) a.models = s.slice(9).split(',').filter(Boolean)
    else if (s.startsWith('--bin=')) a.bin = s.slice(6)
    else if (s.startsWith('--out=')) a.out = s.slice(6)
    else if (s.startsWith('--config-dir=')) a.configDir = s.slice(13)
    else if (s.startsWith('--report=')) a.report = s.slice(9)
    else if (s === '--keep') a.keep = true
    else if (s === '--directed') a.directed = true
  }
  return a
}

/** `real`, `fixture`, `all` and case ids, comma-separated and mixed: `real,fixture-split`. */
export function selectCases(spec: string): Case[] {
  const groups: Record<string, readonly Case[]> = { real: REAL, fixture: FIXTURE, all: [...REAL, ...FIXTURE] }
  const ids = new Set(spec.split(',').flatMap(part => (groups[part] ?? [{ id: part }]).map(c => c.id)))
  return [...REAL, ...FIXTURE].filter(c => ids.has(c.id))
}

type Row = { model: string; caseId: string; costUsd: number; turns: number; reading: SessionReading; checks: Check[]; sessionId: string }

function printRows(rows: readonly Row[]): void {
  const header = ['model', 'case', 'refactor', 'errors', 'reached', 'shell mv', 'patch mv', 'notes', 'checks', 'turns', 'cost']
  console.log(header.join('\t'))
  for (const r of rows) {
    console.log(
      [
        r.model,
        r.caseId,
        `${r.reading.refactorCalls} (${r.reading.operations.join(' ')})`,
        r.reading.refactorErrors,
        r.reading.reachedBy,
        r.reading.shellMoves,
        r.reading.patchMoves,
        r.reading.notes,
        r.checks.map(c => `${c.pass ? '✓' : '✗'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('; '),
        r.turns,
        `$${r.costUsd.toFixed(2)}`,
      ].join('\t'),
    )
  }
  const byModel = new Map<string, Row[]>()
  for (const r of rows) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r])
  console.log('\nRanking — tasks done through Refactor, with every check green:')
  for (const [model, list] of [...byModel].sort((a, b) => score(b[1]) - score(a[1]))) {
    console.log(`  ${model}: ${score(list)}/${list.length}`)
  }
}

function score(rows: readonly Row[]): number {
  return rows.filter(r => r.reading.refactorCalls > 0 && r.reading.refactorErrors === 0 && r.checks.every(c => c.pass)).length
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.report) {
    printRows(JSON.parse(readFileSync(join(args.report, 'rows.json'), 'utf8')))
    return
  }
  mkdirSync(args.out, { recursive: true })
  const rows: Row[] = []
  for (const model of args.models) {
    const [profile, modelId] = model.includes(':') ? model.split(':', 2) as [string, string] : [null, model]
    for (const c of selectCases(args.cases)) {
      const ws = c.setup(join(args.out, `${c.id}-${modelId.replace(/[^\w.-]/g, '_')}`))
      if (c.id.startsWith('ts-')) baselineOf(c.id, ws, TSC)
      const started = Date.now()
      // Set only for another provider's prepared config: setting it, even to
      // the default path, changes where the app looks for its credentials.
      const ownConfig = profile && args.configDir ? args.configDir : null
      const configDir = ownConfig ?? process.env.CLAUDIN_CONFIG_DIR ?? join(homedir(), '.claudin')
      const res = await runHeadless({
        bin: args.bin,
        model: modelId,
        cwd: ws,
        prompt: args.directed ? `${c.prompt}\n${DIRECTED}` : c.prompt,
        timeoutMs: c.timeoutMs,
        // Memory off: a worktree of this repo loads the user's own memories, and
        // one of them prescribes a differential build check after any split —
        // 50 of the directed #216 session's 92 turns and most of its $8.10.
        // No memory names Refactor, so leaving them out tilts nothing.
        env: {
          ...(ownConfig ? { CLAUDIN_CONFIG_DIR: ownConfig } : {}),
          CLAUDIN_DISABLE_BACKGROUND_TASKS: '1',
          CLAUDIN_DISABLE_AUTO_MEMORY: '1',
        },
      })
      const path = res.sessionId ? join(configDir, 'projects', ws.replace(/[^A-Za-z0-9]/g, '-'), `${res.sessionId}.jsonl`) : ''
      const transcript = path && existsSync(path) ? readFileSync(path, 'utf8') : ''
      const uses = toolUsesOf(transcript)
      const row: Row = {
        model,
        caseId: c.id,
        costUsd: res.totalCostUsd > 0 ? res.totalCostUsd : transcriptCost(transcript, modelId),
        turns: res.calls.length,
        reading: readSession(uses),
        checks: c.checks(ws),
        sessionId: res.sessionId,
      }
      rows.push(row)
      writeFileSync(join(args.out, 'rows.json'), JSON.stringify(rows, null, 2))
      console.error(`${model} ${c.id}: ${row.reading.refactorCalls} Refactor, ${row.checks.filter(k => k.pass).length}/${row.checks.length} checks, $${row.costUsd.toFixed(2)}, ${Math.round((Date.now() - started) / 1000)}s`)
      if (!args.keep && c.id.startsWith('fixture')) rmSync(ws, { recursive: true, force: true })
    }
  }
  if (!args.keep) for (const { repo, dir } of worktrees) run(`git -C ${repo} worktree remove --force ${dir}`, repo)
  printRows(rows)
  console.log(`\nrun dir: ${args.out}`)
}

if (import.meta.main) await main()
