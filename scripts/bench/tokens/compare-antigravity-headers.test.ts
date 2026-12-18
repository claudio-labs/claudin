import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareHeaders,
  DEFAULT_FIXTURE,
  judge,
  judgeAll,
  normalizeHeader,
  parseArgs,
  parseCapture,
  renderReport,
  type CapturedRequest,
  type FixtureMap,
} from './compare-antigravity-headers.ts'

const UA = 'antigravity/cli/1.6.0 (aidev_client; os_type=linux; arch=amd64; cl=1046865824; auth_method=consumer)'
const AGY_POST: Array<[string, string]> = [
  ['Host', 'daily-cloudcode-pa.googleapis.com'],
  ['User-Agent', UA],
  ['Content-Length', '<n>'],
  ['Authorization', 'Bearer <token>'],
  ['Content-Type', 'application/json'],
  ['Accept-Encoding', 'gzip'],
]

function captured(overrides: Partial<CapturedRequest> = {}): CapturedRequest {
  return {
    method: 'POST',
    http_version: 'HTTP/1.1',
    host: 'daily-cloudcode-pa.googleapis.com',
    path: '/v1internal:loadCodeAssist',
    headers: AGY_POST.map(([n, v]) => [n, n === 'Content-Length' ? '42' : v] as [string, string]),
    ...overrides,
  }
}

const fixture: FixtureMap = {
  'daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist': { method: 'POST', httpVersion: 'HTTP/1.1', headers: AGY_POST },
}

describe('normalizeHeader / compareHeaders', () => {
  test('length and token are placeholders on both sides', () => {
    expect(normalizeHeader('Content-Length', '12345')).toBe('<n>')
    expect(normalizeHeader('authorization', 'Bearer ya29.a0ARrdaM')).toBe('Bearer <token>')
    expect(normalizeHeader('User-Agent', UA)).toBe(UA)
    expect(compareHeaders([['Content-Length', '12345']], [['Content-Length', '<n>']])).toEqual([])
    expect(compareHeaders([['Authorization', 'Bearer x']], [['Authorization', 'Bearer <token>']])).toEqual([])
  })

  test('a swapped header and a changed value each name their position', () => {
    expect(compareHeaders([['Host', 'a'], ['X-Extra', '1'], ['User-Agent', UA]], [['Host', 'a'], ['User-Agent', UA]])).toEqual([
      'header count: 3 ≠ 2',
      'header #2: X-Extra ≠ User-Agent',
    ])
    expect(compareHeaders([['Accept-Encoding', 'br']], [['Accept-Encoding', 'gzip']])).toEqual(['header #1 Accept-Encoding: br ≠ gzip'])
  })
})

describe('judge', () => {
  test("a block in agy's order and wording matches", () => {
    expect(judge(captured(), fixture)).toEqual({
      route: 'daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
      method: 'POST',
      httpVersion: 'HTTP/1.1',
      kind: 'match',
    })
  })

  test('the first difference is the one reported', () => {
    const got = captured({ headers: [['Host', 'daily-cloudcode-pa.googleapis.com'], ['User-Agent', 'node'], ...AGY_POST.slice(2)] })
    expect(judge(got, fixture)).toMatchObject({ kind: 'differ', differences: ['header #2 User-Agent: node ≠ ' + UA] })
  })

  test('method and version lead the differences', () => {
    const got = captured({ method: 'GET', http_version: 'HTTP/2.0', headers: [] })
    const verdict = judge(got, fixture)
    expect(verdict.kind === 'differ' && verdict.differences.slice(0, 2)).toEqual(['http version: HTTP/2.0 ≠ HTTP/1.1', 'method: GET ≠ POST'])
  })

  test('a route agy never sent is read against the pattern, not failed', () => {
    const token = captured({ host: 'oauth2.googleapis.com', path: '/token' })
    expect(judge(token, fixture)).toEqual({
      route: 'oauth2.googleapis.com/token',
      method: 'POST',
      httpVersion: 'HTTP/1.1',
      kind: 'unfixtured',
      headerNames: AGY_POST.map(([n]) => n),
    })
  })
})

describe('parseCapture', () => {
  test('blank lines are skipped, records kept in order', () => {
    const a = captured()
    const b = captured({ path: '/v1internal:fetchUserInfo' })
    expect(parseCapture(`${JSON.stringify(a)}\n\n${JSON.stringify(b)}\n`)).toEqual([a, b])
  })

  test('a line that is not a capture names its number', () => {
    expect(() => parseCapture(`${JSON.stringify(captured())}\nnot json`)).toThrow('capture line 2 is not JSON')
    expect(() => parseCapture('{"method":"POST"}')).toThrow('capture line 1 is not a header record')
  })
})

describe('renderReport', () => {
  test('one line per request with the tallies last', () => {
    const verdicts = judgeAll(
      [
        captured(),
        captured({ headers: [['Host', 'x']] }),
        captured({ host: 'oauth2.googleapis.com', path: '/token' }),
        captured({ method: 'GET', headers: [['Host', 'www.googleapis.com'], ['User-Agent', 'Go-http-client/1.1'], ['Authorization', 'Bearer <token>'], ['Accept-Encoding', 'gzip']], host: 'www.googleapis.com', path: '/oauth2/v2/userinfo' }),
      ],
      fixture,
    )
    const report = renderReport(verdicts)
    expect(report).toContain('= daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist  POST HTTP/1.1  agy\'s block')
    expect(report).toContain('≠ daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist  POST HTTP/1.1\n    header count: 1 ≠ 6')
    expect(report).toContain('? oauth2.googleapis.com/token  POST HTTP/1.1  (no agy fixture) — agy pattern')
    expect(report).toContain('4 request(s): 1 match, 1 differ, 2 without a fixture')
  })

  test('a block that is not agy pattern says so', () => {
    const verdicts = judgeAll([captured({ host: 'oauth2.googleapis.com', path: '/token', headers: [['Connection', 'keep-alive'], ...AGY_POST] })], fixture)
    expect(renderReport(verdicts)).toContain('(no agy fixture) — NOT agy pattern')
  })
})

describe('the committed fixture', () => {
  test('is keyed host/path with agy blocks: six headers on a POST, seven on the gzipped model call, four on a GET', async () => {
    const blocks = JSON.parse(readFileSync(DEFAULT_FIXTURE, 'utf8')) as FixtureMap
    const routes = Object.keys(blocks)
    expect(routes.length).toBeGreaterThan(5)
    for (const [route, block] of Object.entries(blocks)) {
      expect(route).toMatch(/^[\w.-]+\.googleapis\.com\/.+$/)
      expect(block.httpVersion).toBe('HTTP/1.1')
      const names = block.headers.map(([n]) => n)
      // agy 1.6.0 gzips a body from 1 KB on, and only the model call's is that big.
      const encoding = route.endsWith(':streamGenerateContent') ? ['Content-Encoding'] : []
      if (block.method === 'POST') {
        expect(names).toEqual(['Host', 'User-Agent', 'Content-Length', 'Authorization', ...encoding, 'Content-Type', 'Accept-Encoding'])
      } else expect(names).toEqual(['Host', 'User-Agent', 'Authorization', 'Accept-Encoding'])
      expect(block.headers[0]).toEqual(['Host', route.split('/')[0]])
    }
  })

  test("every fixture route, replayed as a capture, matches itself", () => {
    const blocks = JSON.parse(readFileSync(DEFAULT_FIXTURE, 'utf8')) as FixtureMap
    const replay = Object.entries(blocks).map(([route, block]) => ({
      method: block.method,
      http_version: block.httpVersion,
      host: route.split('/')[0]!,
      path: route.slice(route.indexOf('/')),
      headers: block.headers,
    }))
    expect(judgeAll(replay, blocks).every(v => v.kind === 'match')).toBe(true)
  })
})

describe('parseArgs', () => {
  test('files split on commas, --fixture and --json are flags', () => {
    expect(parseArgs(['a.jsonl,b.jsonl', '--fixture=x.json', '--json'])).toEqual({ files: ['a.jsonl', 'b.jsonl'], fixture: 'x.json', json: true })
    expect(parseArgs([])).toEqual({ files: [], fixture: DEFAULT_FIXTURE, json: false })
  })
})

describe('the CLI', () => {
  test('exit 0 on a clean capture, 1 on a difference, 2 without a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-headers-'))
    try {
      const clean = join(dir, 'clean.jsonl')
      const dirty = join(dir, 'dirty.jsonl')
      writeFileSync(clean, `${JSON.stringify(captured())}\n`)
      writeFileSync(dirty, `${JSON.stringify(captured({ headers: [['Host', 'x']] }))}\n`)
      const script = join(import.meta.dir, 'compare-antigravity-headers.ts')
      const ok = Bun.spawnSync([process.execPath, script, clean])
      expect(ok.exitCode).toBe(0)
      expect(ok.stdout.toString()).toContain("agy's block")
      const bad = Bun.spawnSync([process.execPath, script, dirty])
      expect(bad.exitCode).toBe(1)
      expect(bad.stdout.toString()).toContain('≠ daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist')
      expect(Bun.spawnSync([process.execPath, script]).exitCode).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
