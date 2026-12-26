#!/usr/bin/env bun
/**
 * `until` on Edit (src/tools/FileEditTool/until.ts), A/B: does the model use it
 * on long blocks, and does the work come out right and no dearer?
 *
 * One headless session per run on a small TypeScript project, with four blocks
 * to take out: a 47-line function and its 33 lines of tests to delete, a
 * 42-line function and a 38-line method to rewrite. The arms are `base`,
 * `placebo` (a variable nothing reads) and `until` (CLAUDIN_EDIT_UNTIL),
 * `--runs` sessions each, in rotating order.
 *
 * After each session: the hidden tests of both rewrites pass, no trace of the
 * deleted function is left, and every line outside the four blocks is as it was.
 *
 * Gate (pre-registered 2026-12-26, before the first run; passed that day, on
 * the second run: scripts/bench/results/edit-until-2026-12.md). In the `until` arm:
 *   1. at least half of the blocks go through `until`;
 *   2. every session passes every check;
 *   3. the median cost is no higher than the placebo's.
 *
 * The sessions run on the user's own login — `claude`'s, or that of the CLI
 * named by `--login-from=claudin` — lent by wire-proxy.ts to a build on an
 * empty config dir (classifier-model-replay.ts does the same).
 * No session starts that could take the run past `--budget-usd`.
 *
 *   bun scripts/bench/ab/edit-until-ab.ts --dry-run     # checks the project and its checks, sends nothing
 *   bun scripts/bench/ab/edit-until-ab.ts [--runs=8] [--model=claude-sonnet-5-6] [--budget-usd=12] [--out=DIR]
 *   bun scripts/bench/ab/edit-until-ab.ts --report=DIR
 *
 * Needs `bun run build` first: it drives this checkout's bin/claudin.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT } from '../../repoRoot'
import { median, runHeadless } from './headlessProbe'
import { messagesCost, messageUsages, toolUsesOf } from './refactor-cases-ab'
import { lendLogin, startWireProxy } from './wire-proxy.ts'

// On by default since the run it passed, so the other arms turn it off.
const ARMS = {
  base: { CLAUDIN_EDIT_UNTIL: '0' },
  placebo: { CLAUDIN_EDIT_UNTIL: '0', CLAUDIN_BENCH_PLACEBO: '1' },
  until: { CLAUDIN_EDIT_UNTIL: '1' },
} as const
type ArmName = keyof typeof ARMS
const ARM_NAMES = Object.keys(ARMS) as ArmName[]
const HOST_ENV_RE = /^(?:CLAUDECODE$|CLAUDE_CODE_|CLAUDIN_|ANTHROPIC_)/
/** The first session's worst case, before any has been priced. */
const FIRST_SESSION_USD = 1

// ---------------------------------------------------------------------------
// The project
// ---------------------------------------------------------------------------

const TIERS = [['bronze', 10, 2], ['silver', 25, 4], ['gold', 50, 7], ['platinum', 100, 11]] as const

const LEGACY_DISCOUNT = `/** The 2024 tiers. Nothing calls it since the coupons replaced them. */
export function legacyDiscount(order: Order): number {
  let percent = 0
${TIERS.map(([name, quantity, percent]) => `  if (order.tier === '${name}') {
    if (order.quantity >= ${quantity * 2}) {
      percent = ${percent * 2}
    } else if (order.quantity >= ${quantity}) {
      percent = ${percent}
    } else {
      percent = ${Math.floor(percent / 2)}
    }
  }`).join('\n')}
  if (order.quantity === 0) {
    percent = 0
  }
  if (percent > 20) {
    percent = 20
  }
  return Math.round((order.cents * order.quantity * percent) / 100)
}
`

const LEGACY_TESTS = `describe('legacyDiscount', () => {
${TIERS.map(([name, quantity, percent]) => `  test('${name}', () => {
    const order = { cents: 1000, quantity: ${quantity}, tier: '${name}' }
    expect(legacyDiscount(order)).toBe(${Math.round((1000 * quantity * percent) / 100)})
    expect(legacyDiscount({ ...order, quantity: 1 })).toBe(${Math.round((1000 * Math.floor(percent / 2)) / 100)})
    expect(legacyDiscount({ ...order, quantity: 0 })).toBe(0)
  })
`).join('\n')}
  test('no tier, no discount', () => {
    expect(legacyDiscount({ cents: 1000, quantity: 10 })).toBe(0)
  })
})
`

const FORMAT_ADDRESS = `export function formatAddress(address: Address): string {
  let out = ''
  if (address.street !== undefined) {
    out = out + address.street
  }
  if (address.number !== undefined) {
    if (out !== '') {
      out = out + ' '
    }
    out = out + String(address.number)
  }
  if (address.complement !== undefined) {
    if (out !== '') {
      out = out + ' ('
      out = out + address.complement
      out = out + ')'
    } else {
      out = out + address.complement
    }
  }
  if (address.city !== undefined) {
    if (out !== '') {
      out = out + '\\n'
    }
    out = out + address.city
  }
  if (address.state !== undefined) {
    if (address.city !== undefined) {
      out = out + ' '
      out = out + address.state
    } else {
      if (out !== '') {
        out = out + '\\n'
      }
      out = out + address.state
    }
  }
  if (out === '') {
    return 'no address'
  }
  return out
}
`

const TABLE = `  table(): string {
    let out = ''
    for (let i = 0; i < this.rows.length; i++) {
      const row = this.rows[i]!
      let line = ''
      for (let k = 0; k < row.length; k++) {
        const cell = row[k]!
        if (k === 0) {
          line = line + cell
        } else {
          line = line + ';'
          line = line + cell
        }
      }
      if (line === '') {
        line = '(empty)'
      }
      if (i === 0) {
        out = out + line
        out = out + '\\n'
        let rule = ''
        for (let k = 0; k < line.length; k++) {
          rule = rule + '='
        }
        out = out + rule
      } else {
        out = out + '\\n'
        out = out + line
      }
    }
    if (out === '') {
      return 'no rows'
    }
    out = out + '\\n'
    out = out + String(this.rows.length)
    out = out + ' rows'
    return out
  }
`

/** Each file as [before, the block, after]; the session may change the block alone. */
const FILES: Record<string, readonly [string, string, string]> = {
  'src/pricing.ts': [
    `export type Order = { cents: number; quantity: number; tier?: string }

export function unitPrice(order: Order): string {
  return \`$\${(order.cents / 100).toFixed(2)}\`
}

`,
    LEGACY_DISCOUNT,
    `
export function orderTotal(order: Order, coupon = 0): number {
  const full = order.cents * order.quantity
  return Math.max(0, full - Math.round((full * coupon) / 100))
}
`,
  ],
  'test/pricing.test.ts': [
    `import { describe, expect, test } from 'bun:test'
import { legacyDiscount, orderTotal, unitPrice } from '../src/pricing.ts'

test('unitPrice', () => {
  expect(unitPrice({ cents: 1999, quantity: 3 })).toBe('$19.99')
})

`,
    LEGACY_TESTS,
    `
describe('orderTotal', () => {
  test('takes the coupon off', () => {
    expect(orderTotal({ cents: 1000, quantity: 3 }, 10)).toBe(2700)
  })
})
`,
  ],
  'src/format.ts': [
    `export type Address = { street?: string; number?: number; complement?: string; city?: string; state?: string }

export function formatPrice(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`
}

`,
    FORMAT_ADDRESS,
    `
export function formatDate(iso: string): string {
  const [year, month, day] = iso.split('-')
  return \`\${day}/\${month}/\${year}\`
}
`,
  ],
  'src/report.ts': [
    `export class Report {
  constructor(
    readonly title: string,
    readonly rows: string[][],
  ) {}

  header(): string {
    return this.title.toUpperCase()
  }

`,
    TABLE,
    `
  footer(): string {
    return \`end of \${this.title}\`
  }
}
`,
  ],
}

const OTHER_FILES: Record<string, string> = {
  'package.json': '{ "name": "shop", "type": "module" }\n',
  'test/report.test.ts': `import { expect, test } from 'bun:test'
import { Report } from '../src/report.ts'

test('header and footer', () => {
  const report = new Report('sales', [])
  expect([report.header(), report.footer()]).toEqual(['SALES', 'end of sales'])
})
`,
}

const PROMPT = `Four changes in this project, and nothing else:
1. Delete legacyDiscount from src/pricing.ts, with its doc comment: nothing calls it.
2. Delete its tests, the describe('legacyDiscount') block of test/pricing.test.ts, and drop it from the import.
3. Rewrite formatAddress in src/format.ts in a few lines. It returns "<street>, <number> - <city>/<STATE>", the state in upper case. Without a number, "s/n" goes in its place. Without a state, there is no slash. The complement is ignored.
4. Rewrite the table() method of src/report.ts in a few lines. It returns one line per row, the cells joined by " | ", each cell padded with spaces at its end to the widest one of its column, and nothing after the last row.
\`bun test\` must pass when you are done.`

const HIDDEN_TEST = `import { expect, test } from 'bun:test'
import { formatAddress } from './src/format.ts'
import { Report } from './src/report.ts'

test('formatAddress', () => {
  const address = { street: 'Rua A', number: 10, complement: 'apto 2', city: 'Recife', state: 'pe' }
  expect(formatAddress(address)).toBe('Rua A, 10 - Recife/PE')
  expect(formatAddress({ ...address, number: undefined })).toBe('Rua A, s/n - Recife/PE')
  expect(formatAddress({ ...address, state: undefined })).toBe('Rua A, 10 - Recife')
})

test('table', () => {
  expect(new Report('r', [['a', 'bb'], ['ccc', 'd']]).table()).toBe('a   | bb\\nccc | d ')
})
`

const REFERENCE: Record<string, string> = {
  'src/pricing.ts': '',
  'test/pricing.test.ts': '',
  'src/format.ts': `export function formatAddress({ street, number, city, state }: Address): string {
  return \`\${street}, \${number ?? 's/n'} - \${city}\${state ? \`/\${state.toUpperCase()}\` : ''}\`
}
`,
  'src/report.ts': `  table(): string {
    const widths = (this.rows[0] ?? []).map((_, k) => Math.max(...this.rows.map(row => row[k]!.length)))
    return this.rows.map(row => row.map((cell, k) => cell.padEnd(widths[k]!)).join(' | ')).join('\\n')
  }
`,
}

function writeProject(ws: string, block = (_file: string, text: string): string => text): void {
  rmSync(ws, { recursive: true, force: true })
  const files = { ...OTHER_FILES, ...Object.fromEntries(Object.entries(FILES).map(([file, [before, text, after]]) => [file, before + block(file, text) + after])) }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(ws, file, '..'), { recursive: true })
    writeFileSync(join(ws, file), text)
  }
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=b@x', '-c', 'user.name=bench', 'commit', '-qm', 'init']]) Bun.spawnSync(['git', ...args], { cwd: ws })
}

/** What does not hold after a session. */
function failures(ws: string): string[] {
  const out: string[] = []
  const read = (file: string): string => (existsSync(join(ws, file)) ? readFileSync(join(ws, file), 'utf8') : '')
  for (const [file, [before, , after]] of Object.entries(FILES)) {
    const text = read(file)
    // The one line of `before` the prompt has changed: the import.
    const head = file === 'test/pricing.test.ts' ? before.replace('legacyDiscount, ', '') : before
    if (!text.startsWith(head.trimEnd()) || !text.endsWith(after.trimStart())) out.push(`${file} changed outside its block`)
    if (text.includes('legacyDiscount')) out.push(`${file} still names legacyDiscount`)
  }
  writeFileSync(join(ws, 'hidden.test.ts'), HIDDEN_TEST)
  const tests = Bun.spawnSync([process.execPath, 'test'], { cwd: ws })
  rmSync(join(ws, 'hidden.test.ts'))
  if (tests.exitCode !== 0) out.push('tests fail')
  return out
}

// ---------------------------------------------------------------------------
// The gate (pure; tested in edit-until-ab.test.ts)
// ---------------------------------------------------------------------------

export type Row = { arm: ArmName; run: number; usd: number; requests: number; blocksByUntil: number; untilErrors: number; failures: string[]; tools: Record<string, number> }

const BLOCKS = Object.keys(FILES).length

export function gateOf(rows: readonly Row[]): Array<[name: string, ok: boolean, detail: string]> {
  const of = (arm: ArmName): Row[] => rows.filter(row => row.arm === arm)
  const until = of('until')
  const used = until.reduce((n, row) => n + row.blocksByUntil, 0)
  const failed = until.filter(row => row.failures.length > 0)
  const cost = (arm: ArmName): number => median(of(arm).map(row => row.usd))
  return [
    ['at least half of the blocks go through until', until.length > 0 && used * 2 >= until.length * BLOCKS, `${used} of ${until.length * BLOCKS}`],
    ['every session passes every check', until.length > 0 && failed.length === 0, `${until.length - failed.length} of ${until.length}${failed.map(row => `; run ${row.run}: ${row.failures.join(', ')}`).join('')}`],
    ['costs no more than the placebo', until.length > 0 && of('placebo').length > 0 && cost('until') <= cost('placebo'), `median $${cost('placebo').toFixed(3)} → $${cost('until').toFixed(3)}`],
  ]
}

function report(rows: readonly Row[]): void {
  console.log(['arm', 'sessions', 'green', 'median cost', 'range', 'requests', 'until blocks', 'until errors', 'tools'].join('\t'))
  for (const arm of ARM_NAMES) {
    const own = rows.filter(row => row.arm === arm)
    if (own.length === 0) continue
    const usd = own.map(row => row.usd)
    const tools: Record<string, number> = {}
    for (const row of own) for (const [name, n] of Object.entries(row.tools)) tools[name] = (tools[name] ?? 0) + n
    const sum = (of: (row: Row) => number): number => own.reduce((n, row) => n + of(row), 0)
    console.log([arm, own.length, own.filter(row => row.failures.length === 0).length, `$${median(usd).toFixed(3)}`, `$${Math.min(...usd).toFixed(3)}–${Math.max(...usd).toFixed(3)}`, median(own.map(row => row.requests)), sum(row => row.blocksByUntil), sum(row => row.untilErrors), JSON.stringify(tools)].join('\t'))
  }
  const gate = gateOf(rows)
  console.log('\ngate:')
  for (const [name, ok, detail] of gate) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
  console.log(gate.every(([, ok]) => ok) ? '\nGATE PASS' : '\nGATE FAIL')
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** The error that ended a session the API refused: the login lent to the run was renewed under it, say. */
export function refusalOf(transcript: string): string | undefined {
  const line = transcript.split('\n').find(text => text.includes('"isApiErrorMessage":true'))
  return line && (JSON.parse(line) as { message: { content: Array<{ text?: string }> } }).message.content[0]?.text
}

async function session(arm: ArmName, run: number, out: string, model: string, env: Record<string, string>): Promise<Row> {
  const ws = join(out, `${arm}-${run}`)
  writeProject(ws)
  const configDir = join(out, 'config')
  const res = await runHeadless({
    bin: join(REPO_ROOT, 'bin/claudin'),
    model,
    cwd: ws,
    prompt: PROMPT,
    timeoutMs: 10 * 60_000,
    env: { ...env, CLAUDIN_CONFIG_DIR: configDir, CLAUDIN_DISABLE_BACKGROUND_TASKS: '1', CLAUDIN_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1', ...ARMS[arm] },
  })
  const path = join(configDir, 'projects', ws.replace(/[^A-Za-z0-9]/g, '-'), `${res.sessionId}.jsonl`)
  const transcript = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const uses = toolUsesOf(transcript)
  const byUntil = uses.filter(use => use.name === 'Edit' && typeof use.input.until === 'string' && use.input.until !== '')
  const messages = messageUsages(transcript, res.calls)
  const refusal = messages.length === 0 ? res.stderr.slice(0, 200) : refusalOf(transcript)
  if (refusal !== undefined) throw new Error(`${arm} ${run} is no result: ${refusal}`)
  const tools: Record<string, number> = {}
  for (const use of uses) tools[use.name] = (tools[use.name] ?? 0) + 1
  return {
    arm,
    run,
    usd: messagesCost(messages, model),
    requests: messages.length,
    blocksByUntil: Math.min(BLOCKS, byUntil.filter(use => !use.isError).length),
    untilErrors: byUntil.filter(use => use.isError).length,
    failures: failures(ws),
    tools,
  }
}

function dryRun(): void {
  const ws = mkdtempSync(join(tmpdir(), 'edit-until-ab-'))
  writeProject(ws)
  console.log('untouched:', failures(ws).join('; ') || 'passes, and it must not')
  writeProject(ws, file => REFERENCE[file]!)
  const test = join(ws, 'test/pricing.test.ts')
  writeFileSync(test, readFileSync(test, 'utf8').replace('legacyDiscount, ', ''))
  console.log('reference:', failures(ws).join('; ') || 'passes')
  console.log('blocks:', Object.entries(FILES).map(([file, [, block]]) => `${file} ${block.trimEnd().split('\n').length} lines`).join(', '))
  rmSync(ws, { recursive: true, force: true })
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const flag = (name: string): string | undefined => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
  if (argv.includes('--dry-run')) return dryRun()
  const finished = flag('report')
  if (finished) return report(JSON.parse(readFileSync(join(finished, 'rows.json'), 'utf8')) as Row[])

  const out = flag('out') ?? mkdtempSync(join(tmpdir(), 'edit-until-ab-'))
  const model = flag('model') ?? 'claude-sonnet-5-6'
  const budget = Number(flag('budget-usd') ?? 12)
  mkdirSync(out, { recursive: true })
  for (const name of Object.keys(process.env)) if (HOST_ENV_RE.test(name)) delete process.env[name]
  const proxy = await startWireProxy(join(out, 'proxy'), { credentialFrom: 'seed' })
  const rows: Row[] = []
  try {
    const envFor = await lendLogin(proxy, flag('login-from') ?? 'claude')
    let spent = 0
    for (let run = 1; run <= Number(flag('runs') ?? 8); run++) {
      for (let k = 0; k < ARM_NAMES.length; k++) {
        const arm = ARM_NAMES[(run - 1 + k) % ARM_NAMES.length]!
        const dearest = rows.length > 0 ? Math.max(...rows.map(row => row.usd)) * 1.5 : FIRST_SESSION_USD
        if (spent + dearest > budget) {
          console.error(`stopped by the budget: $${spent.toFixed(2)} spent, the next session could cost $${dearest.toFixed(2)}`)
          return report(rows)
        }
        const row = await session(arm, run, out, model, envFor(`${arm}-${run}`))
        rows.push(row)
        spent += row.usd
        writeFileSync(join(out, 'rows.json'), JSON.stringify(rows, null, 2))
        console.error(`${arm} ${run}: $${row.usd.toFixed(3)}, ${row.requests} requests, ${row.blocksByUntil} block(s) by until, ${row.failures.join('; ') || 'green'} ($${spent.toFixed(2)} so far)`)
      }
    }
    report(rows)
  } finally {
    await proxy.close()
    console.log(`run dir: ${out}`)
  }
}

if (import.meta.main) await main()
