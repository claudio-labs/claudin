import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

// The header block is written by Node's http client, which `bin/claudin`
// runs on and Bun's node:http does not reproduce, so the driver is bundled for
// node and run there (the webSocket.node.test.ts recipe).
const node = Bun.which('node')
let outDir: string
let report: Record<string, unknown> = {}

beforeAll(async () => {
  if (!node) return
  outDir = mkdtempSync(join(tmpdir(), 'antigravity-http-driver-'))
  const build = Bun.spawnSync([
    process.execPath,
    'build',
    join(import.meta.dir, '__testutils__', 'antigravityHttpNodeDriver.ts'),
    '--target=node',
    '--outdir',
    outDir,
  ])
  if (build.exitCode !== 0) throw new Error(`bundling the node driver failed: ${build.stderr.toString()}`)
  const proc = Bun.spawn([node, join(outDir, 'antigravityHttpNodeDriver.js')], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`node driver exited ${code}: ${stderr}\n${stdout}`)
  report = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
}, 30_000)

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true })
})

const UA = 'antigravity/cli/1.6.0 (aidev_client; os_type=linux; arch=amd64; cl=1046865824; auth_method=consumer)'

// agy's block (1.5.20 on 2026-11-29, the same in 1.6.0 on 2026-12-17 but for
// the UA): this order and casing, no Connection, Accept, Accept-Language or
// Sec-Fetch-Mode.
test.skipIf(!node)('writes agy\'s header block byte for byte', () => {
  const heads = report.heads as string[]
  const host = /\r\nHost: ([^\r]+)/.exec(heads[0]!)?.[1]
  expect(heads[0]).toBe(
    [
      'POST /v1internal:loadCodeAssist HTTP/1.1',
      `Host: ${host}`,
      `User-Agent: ${UA}`,
      'Content-Length: 38',
      'Authorization: Bearer t0k',
      'Content-Type: application/json',
      'Accept-Encoding: gzip',
    ].join('\r\n'),
  )
  expect(heads[1]!.split('\r\n')[0]).toBe('POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1')
})

test.skipIf(!node)('the model call goes gzipped, its Content-Encoding where Go puts it (agy 1.6.0)', () => {
  const head = (report.heads as string[])[1]!
  expect(head.split('\r\n').slice(1).map(line => line.slice(0, line.indexOf(':')))).toEqual([
    'Host',
    'User-Agent',
    'Content-Length',
    'Authorization',
    'Content-Encoding',
    'Content-Type',
    'Accept-Encoding',
  ])
  expect(head).toContain('\r\nContent-Encoding: gzip\r\n')
  const sent = Buffer.from((report.bodies as string[])[1]!, 'base64')
  expect(gunzipSync(sent).toString()).toBe(report.modelCall as string)
  // Node's zlib under Go's header: no mtime, no extra flags, OS 255.
  expect([...sent.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])
})

test.skipIf(!node)('reuses one socket without a Connection header', () => {
  expect(report.sockets).toBe(1)
  expect((report.heads as string[]).every(head => !/\r\nconnection:/i.test(head))).toBe(true)
})

test.skipIf(!node)('a gzip body arrives decoded, without the encoding it no longer has', () => {
  expect(report.firstStatus).toBe(200)
  expect(report.firstBody).toBe('{"cloudaicompanionProject":"p"}')
  expect(report.firstEncoding).toBeNull()
  expect(report.firstLength).toBeNull()
})

test.skipIf(!node)('a chunked event stream reads through', () => {
  expect(report.secondStatus).toBe(200)
  expect(report.secondType).toBe('text/event-stream')
  expect(report.secondBody).toBe('data: {"response":{"candidates":[]}}\r\n\r\n')
})
