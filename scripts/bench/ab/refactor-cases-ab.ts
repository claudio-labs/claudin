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
 * `--cli=claude` runs the same case through Claude Code instead, the arm with
 * no Refactor: its transcript is read from `~/.claude` (or CLAUDE_CONFIG_DIR),
 * its memory and background tasks are off as claudindev's are, and
 * `--directed` is refused. `--isolated` leaves both products their built-in
 * tools (no MCP server, no user settings) and `--effort=<level>` pins the
 * effort, so a cross-CLI row prices the refactor work, not each user's
 * plugins. Every row carries its usage merged from the stream and the
 * transcript (max per field per message: claude's stream flushes usage early)
 * and a list-price cost from it, the same for both CLIs.
 * `--report=<dir>,<dir>` merges finished runs into one table.
 *
 * Every session runs in its own worktree or scratch dir, never `-c`, and
 * `bypassPermissions`, as every headless probe here does.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { REPO_ROOT } from '../../repoRoot'
import { type Call, median, runHeadless } from './headlessProbe'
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
  /** Added to the session's environment. */
  env?: Record<string, string>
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
// On disk, not under a tmpfs /tmp: a session's `cargo test` builds the test
// binaries of every worktree it ran in, and 19 GB of them filled /tmp mid-run
// on 2026-12-13 — claude spent the rest of its session diagnosing it.
const CARGO_TARGET = join(homedir(), '.cache', 'refactor-cases-cargo-target')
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
    // The session's own `cargo check`s share the runner's target directory
    // (one cold build per run, not per session) and half the cores.
    env: { CARGO_TARGET_DIR: CARGO_TARGET, CARGO_BUILD_JOBS: '8' },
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

type MessageUsage = { in: number; out: number; cR: number; cW: number; cW5m: number; cW1h: number }

/**
 * Each assistant message once, in order, its usage merged across the
 * transcript and the stream at the largest value of each field. Both write one
 * line per content block with the message's usage so far, and claude's stream
 * flushes it before the output is final (team memory
 * `token-bench-measurement-traps`).
 */
export function messageUsages(jsonl: string, stream: readonly Pick<Call, 'id' | 'usage'>[] = []): MessageUsage[] {
  const byMessage = new Map<string, MessageUsage>()
  const fold = (id: string, usage: Record<string, unknown>): void => {
    const num = (key: string): number => (typeof usage[key] === 'number' ? (usage[key] as number) : 0)
    const split = (usage.cache_creation ?? {}) as Record<string, unknown>
    const now: MessageUsage = {
      in: num('input_tokens'),
      out: num('output_tokens'),
      cR: num('cache_read_input_tokens'),
      cW: num('cache_creation_input_tokens'),
      cW5m: typeof split.ephemeral_5m_input_tokens === 'number' ? split.ephemeral_5m_input_tokens : 0,
      cW1h: typeof split.ephemeral_1h_input_tokens === 'number' ? split.ephemeral_1h_input_tokens : 0,
    }
    const seen = byMessage.get(id)
    byMessage.set(id, seen ? { in: Math.max(seen.in, now.in), out: Math.max(seen.out, now.out), cR: Math.max(seen.cR, now.cR), cW: Math.max(seen.cW, now.cW), cW5m: Math.max(seen.cW5m, now.cW5m), cW1h: Math.max(seen.cW1h, now.cW1h) } : now)
  }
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
    if (message.id && message.usage) fold(message.id, message.usage)
  }
  for (const call of stream) if (call.id) fold(call.id, call.usage as unknown as Record<string, unknown>)
  return [...byMessage.values()]
}

export type SessionUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** The part of `cacheWrite` written at the 1h TTL. */
  cacheWrite1h: number
  /** The prompt of the first request: system, tools and the first message. */
  firstContext: number
  peakContext: number
  requests: number
}

export function sessionUsage(messages: readonly MessageUsage[]): SessionUsage {
  const context = (u: MessageUsage): number => u.in + u.cR + u.cW
  const sum = (key: keyof MessageUsage): number => messages.reduce((total, u) => total + u[key], 0)
  return {
    input: sum('in'),
    output: sum('out'),
    cacheRead: sum('cR'),
    cacheWrite: sum('cW'),
    cacheWrite1h: sum('cW1h'),
    firstContext: messages[0] ? context(messages[0]) : 0,
    peakContext: messages.reduce((peak, u) => Math.max(peak, context(u)), 0),
    requests: messages.length,
  }
}

/**
 * What a session cost at list price, from its messages: a session killed at
 * its timeout never prints the `result` event that carries the total, and
 * claude's total is priced by claude.
 */
export function messagesCost(messages: readonly MessageUsage[], model: string): number {
  return messages.reduce((total, usage) => total + costOf(model, usage), 0)
}

export function transcriptCost(jsonl: string, model: string): number {
  return messagesCost(messageUsages(jsonl), model)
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
  cli: 'claudin' | 'claude'
  isolated: boolean
  effort?: string
  configDir?: string
  report?: string
}

/** The sentence `--directed` adds: the tool by name, nothing about how to call it. */
export const DIRECTED = 'Use the Refactor tool for the moves and renames.'

function parseArgs(argv: string[]): Args {
  const a: Args = {
    cases: 'fixture',
    models: ['claude-sonnet-5-5'],
    bin: '',
    out: join(tmpdir(), `refactor-cases-${new Date().toISOString().replace(/[:.]/g, '-')}`),
    keep: false,
    directed: false,
    cli: 'claudin',
    isolated: false,
  }
  for (const s of argv) {
    if (s.startsWith('--cases=')) a.cases = s.slice(8)
    else if (s.startsWith('--models=')) a.models = s.slice(9).split(',').filter(Boolean)
    else if (s.startsWith('--bin=')) a.bin = s.slice(6)
    else if (s.startsWith('--out=')) a.out = s.slice(6)
    else if (s.startsWith('--config-dir=')) a.configDir = s.slice(13)
    else if (s.startsWith('--report=')) a.report = s.slice(9)
    else if (s.startsWith('--effort=')) a.effort = s.slice(9)
    else if (s === '--cli=claude') a.cli = 'claude'
    else if (s === '--keep') a.keep = true
    else if (s === '--directed') a.directed = true
    else if (s === '--isolated') a.isolated = true
  }
  a.bin ||= a.cli === 'claude' ? 'claude' : 'claudindev'
  return a
}

/** `real`, `fixture`, `all` and case ids, comma-separated and mixed: `real,fixture-split`. */
export function selectCases(spec: string): Case[] {
  const groups: Record<string, readonly Case[]> = { real: REAL, fixture: FIXTURE, all: [...REAL, ...FIXTURE] }
  const ids = new Set(spec.split(',').flatMap(part => (groups[part] ?? [{ id: part }]).map(c => c.id)))
  return [...REAL, ...FIXTURE].filter(c => ids.has(c.id))
}

type Row = {
  model: string
  caseId: string
  costUsd: number
  turns: number
  reading: SessionReading
  checks: Check[]
  sessionId: string
  // From the cross-CLI A/B on (2026-12-13); absent in earlier rows.json.
  /** `claudin`, `claudin+directed` or `claude`. */
  arm?: string
  usage?: SessionUsage
  /** List price from `usage`, the same table for every CLI. */
  apiCostUsd?: number
  wallSeconds?: number
  toolMix?: Record<string, number>
}

const thousands = (n: number | undefined): string => (n === undefined ? '' : `${(n / 1000).toFixed(1)}k`)

function printRows(rows: readonly Row[]): void {
  const header = ['arm', 'model', 'case', 'refactor', 'errors', 'reached', 'shell mv', 'patch mv', 'notes', 'checks', 'turns', 'tools', 'cache R', 'cache W', 'input', 'output', 'first ctx', 'peak ctx', 'wall', 'cost', 'cli cost']
  console.log(header.join('\t'))
  for (const r of rows) {
    console.log(
      [
        r.arm ?? 'claudin',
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
        r.toolMix ? Object.values(r.toolMix).reduce((n, k) => n + k, 0) : '',
        thousands(r.usage?.cacheRead),
        thousands(r.usage?.cacheWrite),
        thousands(r.usage?.input),
        thousands(r.usage?.output),
        thousands(r.usage?.firstContext),
        thousands(r.usage?.peakContext),
        r.wallSeconds === undefined ? '' : `${r.wallSeconds}s`,
        `$${(r.apiCostUsd ?? r.costUsd).toFixed(2)}`,
        `$${r.costUsd.toFixed(2)}`,
      ].join('\t'),
    )
  }
  printByCase(rows)
  const byModel = new Map<string, Row[]>()
  for (const r of rows) {
    const key = `${r.arm ?? 'claudin'} ${r.model}`
    byModel.set(key, [...(byModel.get(key) ?? []), r])
  }
  console.log('\nRanking — tasks done through Refactor, with every check green:')
  for (const [model, list] of [...byModel].sort((a, b) => score(b[1]) - score(a[1]))) {
    console.log(`  ${model}: ${score(list)}/${list.length}`)
  }
}

function score(rows: readonly Row[]): number {
  return rows.filter(r => r.reading.refactorCalls > 0 && r.reading.refactorErrors === 0 && r.checks.every(c => c.pass)).length
}

/**
 * Per case, each arm's median and range over its runs: the cost claim of a
 * cross-CLI A/B stands only where the ranges do not overlap.
 */
function printByCase(rows: readonly Row[]): void {
  const groups = new Map<string, Row[]>()
  for (const r of rows) {
    const key = `${r.caseId}\t${r.arm ?? 'claudin'}`
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  if ([...groups.values()].every(list => list.length < 2) && new Set(rows.map(r => r.arm)).size < 2) return
  console.log('\nBy case — median [min–max] over the runs of each arm:')
  console.log(['case', 'arm', 'runs', 'green', 'refactor', 'turns', 'cache R', 'cache W', 'output', 'wall', 'cost'].join('\t'))
  const spread = (values: number[], show: (n: number) => string): string =>
    values.length < 2 ? show(values[0] ?? 0) : `${show(median(values))} [${show(Math.min(...values))}–${show(Math.max(...values))}]`
  for (const [key, list] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const usage = list.map(r => r.usage)
    const has = usage.every(u => u !== undefined)
    console.log(
      [
        key,
        list.length,
        list.filter(r => r.checks.every(c => c.pass)).length,
        list.filter(r => r.reading.refactorCalls > 0).length,
        spread(list.map(r => r.turns), String),
        has ? spread(usage.map(u => u!.cacheRead), thousands) : '',
        has ? spread(usage.map(u => u!.cacheWrite), thousands) : '',
        has ? spread(usage.map(u => u!.output), thousands) : '',
        spread(list.map(r => r.wallSeconds ?? 0), n => `${n}s`),
        spread(list.map(r => r.apiCostUsd ?? r.costUsd), n => `$${n.toFixed(2)}`),
      ].join('\t'),
    )
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.report) {
    printRows(args.report.split(',').flatMap(dir => JSON.parse(readFileSync(join(dir, 'rows.json'), 'utf8')) as Row[]))
    return
  }
  const claude = args.cli === 'claude'
  if (claude && args.directed) throw new Error('--directed names the Refactor tool, which claude does not have')
  const arm = claude ? 'claude' : args.directed ? 'claudin+directed' : 'claudin'
  const extraArgs = [
    ...(args.effort ? ['--effort', args.effort] : []),
    ...(args.isolated ? ['--strict-mcp-config', '--setting-sources', 'project,local'] : []),
  ]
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
      const configDir = claude
        ? (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'))
        : (ownConfig ?? process.env.CLAUDIN_CONFIG_DIR ?? join(homedir(), '.claudin'))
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
        env: claude
          ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...c.env }
          : {
              ...(ownConfig ? { CLAUDIN_CONFIG_DIR: ownConfig } : {}),
              CLAUDIN_DISABLE_BACKGROUND_TASKS: '1',
              CLAUDIN_DISABLE_AUTO_MEMORY: '1',
              ...c.env,
            },
        extraArgs,
      })
      // The session alone: the checks below run the project's compiler.
      const wallSeconds = Math.round((Date.now() - started) / 1000)
      const path = res.sessionId ? join(configDir, 'projects', ws.replace(/[^A-Za-z0-9]/g, '-'), `${res.sessionId}.jsonl`) : ''
      const transcript = path && existsSync(path) ? readFileSync(path, 'utf8') : ''
      const uses = toolUsesOf(transcript)
      const messages = messageUsages(transcript, res.calls)
      const toolMix: Record<string, number> = {}
      for (const use of uses) toolMix[use.name] = (toolMix[use.name] ?? 0) + 1
      const row: Row = {
        model,
        caseId: c.id,
        costUsd: res.totalCostUsd > 0 ? res.totalCostUsd : transcriptCost(transcript, modelId),
        turns: Math.max(res.calls.length, messages.length),
        reading: readSession(uses),
        checks: c.checks(ws),
        sessionId: res.sessionId,
        arm,
        usage: sessionUsage(messages),
        apiCostUsd: messagesCost(messages, modelId),
        wallSeconds,
        toolMix,
      }
      rows.push(row)
      writeFileSync(join(args.out, 'rows.json'), JSON.stringify(rows, null, 2))
      console.error(`${arm} ${model} ${c.id}: ${row.reading.refactorCalls} Refactor, ${row.checks.filter(k => k.pass).length}/${row.checks.length} checks, $${row.apiCostUsd!.toFixed(2)} at list price ($${row.costUsd.toFixed(2)} as the CLI counts it), ${wallSeconds}s`)
      if (!args.keep && c.id.startsWith('fixture')) rmSync(ws, { recursive: true, force: true })
    }
  }
  if (!args.keep) for (const { repo, dir } of worktrees) run(`git -C ${repo} worktree remove --force ${dir}`, repo)
  printRows(rows)
  console.log(`\nrun dir: ${args.out}`)
}

if (import.meta.main) await main()
