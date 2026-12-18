#!/usr/bin/env bun
/**
 * Diffs a live capture of claudin's Antigravity requests against agy 1.6.0's
 * header blocks (`header-blocks.json`, the fixture `goHeaderBlock` is checked
 * against offline; re-captured 2026-12-17). A capture of agy itself diffs the
 * same way, which is how a new agy version shows what moved. The capture is what `antigravity-header-log.py` wrote behind
 * mitmdump: one JSON line per request — method, HTTP version, host, path and the
 * headers in wire order, the token already replaced by `Bearer <token>`.
 *
 * Per request: `=` the block matches agy's for that route; `≠` the first
 * difference; `(no agy fixture)` the route was never captured from agy — its
 * block is printed, to be read against agy's pattern (Host, User-Agent,
 * Content-Length, Authorization, Content-Type, Accept-Encoding) by eye.
 * Content-Length is compared as `<n>`, Authorization as `Bearer <token>`.
 *
 * Usage:
 *   bun scripts/bench/tokens/compare-antigravity-headers.ts <capture.jsonl>[,<b>.jsonl…] [--fixture=<json>] [--json]
 *
 * Exit 1 when any request that has a fixture differs from it.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from '../../repoRoot'

export const DEFAULT_FIXTURE = join(
  REPO_ROOT,
  'src/providers/shims/gemini/antigravity/__fixtures__/header-blocks.json',
)

/** One JSON line from antigravity-header-log.py. */
export type CapturedRequest = {
  method: string
  http_version: string
  host: string
  path: string
  headers: Array<[string, string]>
}

/** One block of header-blocks.json, keyed `host/path`. */
export type FixtureBlock = { method: string; httpVersion: string; headers: Array<[string, string]> }
export type FixtureMap = Record<string, FixtureBlock>

export type Verdict =
  | { route: string; method: string; httpVersion: string; kind: 'match' }
  | { route: string; method: string; httpVersion: string; kind: 'differ'; differences: string[] }
  | { route: string; method: string; httpVersion: string; kind: 'unfixtured'; headerNames: string[] }

/** The fixture's placeholders: the real length and token never reach the comparison. */
export function normalizeHeader(name: string, value: string): string {
  const lower = name.toLowerCase()
  if (lower === 'authorization') return 'Bearer <token>'
  if (lower === 'content-length') return '<n>'
  return value
}

/** The differences between two header blocks in wire order; empty when they are the same. */
export function compareHeaders(captured: Array<[string, string]>, fixture: Array<[string, string]>): string[] {
  const differences: string[] = []
  if (captured.length !== fixture.length) differences.push(`header count: ${captured.length} ≠ ${fixture.length}`)
  const pairs = Math.min(captured.length, fixture.length)
  for (let i = 0; i < pairs; i++) {
    const [gotName, gotValue] = captured[i]!
    const [wantName, wantValue] = fixture[i]!
    if (gotName !== wantName) {
      differences.push(`header #${i + 1}: ${gotName} ≠ ${wantName}`)
      continue
    }
    const got = normalizeHeader(gotName, gotValue)
    const want = normalizeHeader(wantName, wantValue)
    if (got !== want) differences.push(`header #${i + 1} ${gotName}: ${got} ≠ ${want}`)
  }
  return differences
}

export function judge(req: CapturedRequest, fixture: FixtureMap): Verdict {
  const route = `${req.host}${req.path}`
  const base = { route, method: req.method, httpVersion: req.http_version }
  const block = fixture[route]
  if (!block) return { ...base, kind: 'unfixtured', headerNames: req.headers.map(([name]) => name) }
  const differences = [...compareHeaders(req.headers, block.headers)]
  if (req.method !== block.method) differences.unshift(`method: ${req.method} ≠ ${block.method}`)
  if (req.http_version !== block.httpVersion) differences.unshift(`http version: ${req.http_version} ≠ ${block.httpVersion}`)
  return differences.length ? { ...base, kind: 'differ', differences } : { ...base, kind: 'match' }
}

export function judgeAll(requests: CapturedRequest[], fixture: FixtureMap): Verdict[] {
  return requests.map(req => judge(req, fixture))
}

/** Blank lines are skipped; a line that is not a capture names its number. */
export function parseCapture(text: string): CapturedRequest[] {
  const out: CapturedRequest[] = []
  text.split('\n').forEach((line, index) => {
    if (!line.trim()) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`capture line ${index + 1} is not JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as CapturedRequest).method !== 'string' ||
      typeof (parsed as CapturedRequest).http_version !== 'string' ||
      typeof (parsed as CapturedRequest).host !== 'string' ||
      typeof (parsed as CapturedRequest).path !== 'string' ||
      !Array.isArray((parsed as CapturedRequest).headers)
    ) {
      throw new Error(`capture line ${index + 1} is not a header record`)
    }
    out.push(parsed as CapturedRequest)
  })
  return out
}

const AGY_PATTERN = ['Host', 'User-Agent', 'Content-Length', 'Authorization', 'Content-Type', 'Accept-Encoding']

export function renderReport(verdicts: Verdict[]): string {
  const lines: string[] = []
  let matched = 0
  let differed = 0
  let unfixtured = 0
  for (const v of verdicts) {
    const head = `${v.route}  ${v.method} ${v.httpVersion}`
    if (v.kind === 'match') {
      matched++
      lines.push(`= ${head}  agy's block`)
    } else if (v.kind === 'differ') {
      differed++
      lines.push(`≠ ${head}`)
      for (const d of v.differences) lines.push(`    ${d}`)
    } else {
      unfixtured++
      const bare = v.method === 'GET' && v.headerNames.join() === ['Host', 'User-Agent', 'Authorization', 'Accept-Encoding'].join()
      const six = v.headerNames.join() === AGY_PATTERN.join()
      lines.push(`? ${head}  (no agy fixture)${six || bare ? ' — agy pattern' : ' — NOT agy pattern'}`)
      lines.push(`    ${v.headerNames.join(', ')}`)
    }
  }
  lines.push('')
  lines.push(`${verdicts.length} request(s): ${matched} match, ${differed} differ, ${unfixtured} without a fixture`)
  return lines.join('\n')
}

export function parseArgs(argv: readonly string[]): { files: string[]; fixture: string; json: boolean } {
  const files: string[] = []
  let fixture = DEFAULT_FIXTURE
  let json = false
  for (const arg of argv) {
    if (arg.startsWith('--fixture=')) fixture = arg.slice('--fixture='.length)
    else if (arg === '--json') json = true
    else files.push(...arg.split(',').filter(Boolean))
  }
  return { files, fixture, json }
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  if (!args.files.length) {
    console.error('usage: compare-antigravity-headers.ts <capture.jsonl>[,…] [--fixture=<json>] [--json]')
    process.exit(2)
  }
  const requests = args.files.flatMap(file => {
    if (!existsSync(file)) throw new Error(`no capture at ${file}`)
    return parseCapture(readFileSync(file, 'utf8'))
  })
  const fixture = JSON.parse(readFileSync(args.fixture, 'utf8')) as FixtureMap
  const verdicts = judgeAll(requests, fixture)
  if (args.json) console.log(JSON.stringify(verdicts, null, 2))
  else console.log(renderReport(verdicts))
  process.exit(verdicts.some(v => v.kind === 'differ') ? 1 : 0)
}
