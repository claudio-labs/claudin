import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { REPO_ROOT } from '../repoRoot'
import { EventStreamCodec } from '@smithy/eventstream-codec'
import { bedrockStream, converseStream, smokeBinary } from './smoke-binary'

const fakes = mkdtempSync(join(tmpdir(), 'smoke-binary-test-'))
afterAll(() => rmSync(fakes, { recursive: true, force: true }))

// A "binary" is a bun script behind a shebang, so it runs the way the copy does.
// The shebang holds bun's path: the smoke drops from PATH every directory with
// an `rg`, and Homebrew's has both.
function fakeBinary(name: string, body: string): string {
  const path = join(fakes, name)
  writeFileSync(path, `#!${process.execPath}\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const answerFromMock = `
const res = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST' })
console.log(await res.text())
`

// Reads the frames' base64 payloads straight out of the bytes and prints each event's JSON.
const answerFromBedrockMock = `
if (!process.env.AWS_ACCESS_KEY_ID) process.exit(5)
const res = await fetch(process.env.ANTHROPIC_BEDROCK_BASE_URL + '/model/m/invoke-with-response-stream', { method: 'POST' })
const raw = Buffer.from(await res.arrayBuffer()).toString('latin1')
for (const [, b64] of raw.matchAll(/"bytes":"([^"]+)"/g)) console.log(Buffer.from(b64, 'base64').toString())
`

// Answers the two calls the mock asks for with what the expressions give: the
// image it sends back, from `onDisk`, and the result of the search, from `word`.
const runToolsFromMock = (image: string, found: string): string => `
const { readFileSync } = require('node:fs')
const post = async messages => (await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', body: JSON.stringify({ tools: [{}], messages }) })).text()
const asked = await post([{ role: 'user', content: 'hi' }])
const [read, search] = [...asked.matchAll(/^data: (.*partial_json.*)$/gm)].map(m => JSON.parse(JSON.parse(m[1]).delta.partial_json))
const onDisk = readFileSync(read.file_path).toString('base64')
const word = readFileSync(search.path + '/notes.txt', 'utf8')
console.log(await post([{ role: 'user', content: [
  { type: 'tool_result', tool_use_id: 'read', content: [{ type: 'image', source: { data: ${image} } }] },
  { type: 'tool_result', tool_use_id: 'search', content: ${found} },
] }]))
`

describe.skipIf(process.platform === 'win32')('smokeBinary', () => {
  test('passes a binary that prints the text the mock streamed', async () => {
    const result = await smokeBinary(fakeBinary('answers', answerFromMock), 20_000)
    expect(result).toEqual({ ok: true, detail: 'answered (1 request(s) to the mock)' })
  })

  test('fails a binary that only knows its version, which is all --version checks', async () => {
    const result = await smokeBinary(fakeBinary('version-only', `console.log('1.1.46 (Claudin)')`), 20_000)
    expect(result.ok).toBe(false)
    expect(result.detail).toStartWith('exit 0 without the mock’s answer, 0 request(s)')
  })

  test('fails a binary that crashes at startup, and shows the error', async () => {
    const crash = `throw new TypeError("undefined is not an object (evaluating 'getFsImplementation().existsSync')")`
    const result = await smokeBinary(fakeBinary('crashes', crash), 20_000)
    expect(result.ok).toBe(false)
    expect(result.detail).toStartWith('exit 1, 0 request(s)')
    expect(result.detail).toContain('getFsImplementation().existsSync')
  })

  test('runs a copy outside the checkout, from a cwd outside it', async () => {
    const guard = `
if (process.cwd().startsWith(${JSON.stringify(REPO_ROOT)})) process.exit(3)
if (import.meta.path.startsWith(${JSON.stringify(fakes)})) process.exit(4)
${answerFromMock}`
    const result = await smokeBinary(fakeBinary('guarded', guard), 20_000)
    expect(result.detail).toBe('answered (1 request(s) to the mock)')
  })

  test('kills a binary that never answers', async () => {
    const result = await smokeBinary(fakeBinary('hangs', 'setInterval(() => {}, 1000)'), 500)
    expect(result.ok).toBe(false)
    expect(result.detail).toStartWith('timed out after 500 ms')
  })

  test('the bedrock lane passes a binary that reads the event-stream answer, with env credentials', async () => {
    const result = await smokeBinary(fakeBinary('bedrock-answers', answerFromBedrockMock), 20_000, 'bedrock')
    expect(result).toEqual({ ok: true, detail: 'answered (1 request(s) to the mock)' })
  })

  test('the bedrock lane fails a binary whose Bedrock client never loads', async () => {
    const crash = `console.log("API Error: undefined is not a constructor (evaluating 'new AnthropicBedrock2(bedrockArgs)')"); process.exit(1)`
    const result = await smokeBinary(fakeBinary('bedrock-crashes', crash), 20_000, 'bedrock')
    expect(result.ok).toBe(false)
    expect(result.detail).toStartWith('exit 1, 0 request(s)')
    expect(result.detail).toContain('AnthropicBedrock2')
  })

  test('the anthropic lane does not answer a Bedrock request', async () => {
    const result = await smokeBinary(fakeBinary('bedrock-on-anthropic', answerFromBedrockMock), 20_000)
    expect(result.ok).toBe(false)
  })

  test('the converse lane answers converse-stream, not invoke-with-response-stream', async () => {
    const converse = `
const res = await fetch(process.env.ANTHROPIC_BEDROCK_BASE_URL + '/model/m/converse-stream', { method: 'POST' })
console.log(Buffer.from(await res.arrayBuffer()).toString('latin1'))
`
    expect(await smokeBinary(fakeBinary('converse-answers', converse), 20_000, 'converse')).toEqual({
      ok: true,
      detail: 'answered (1 request(s) to the mock)',
    })
    expect((await smokeBinary(fakeBinary('converse-on-invoke', answerFromBedrockMock), 20_000, 'converse')).ok).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('smokeBinary, the vendored lane', () => {
  const installed = join(fakes, 'installed')
  const run = (name: string, image: string, found: string) => {
    mkdirSync(join(installed, 'vendor'), { recursive: true })
    return smokeBinary(fakeBinary(join('installed', name), runToolsFromMock(image, found)), 20_000, 'vendored')
  }

  test('passes a binary that scales the image down and finds the word', async () => {
    expect(await run('works', `'smaller'`, `'notes.txt:1:' + word`)).toEqual({
      ok: true,
      detail: 'answered (2 request(s) to the mock)',
    })
  })

  test('fails one whose sharp did not load: the image comes back as it is', async () => {
    const result = await run('no-sharp', 'onDisk', 'word')
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('sharp: the image came back as it is on disk')
  })

  test('fails one that sends no image back', async () => {
    const result = await run('no-image', 'undefined', 'word')
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('sharp: no image came back for the Read')
  })

  test('leaves no rg on PATH to answer for the vendored one', async () => {
    const system = join(fakes, 'system')
    mkdirSync(system)
    writeFileSync(join(system, 'rg'), '#!/bin/sh\n')
    chmodSync(join(system, 'rg'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${system}${delimiter}${path}`
    try {
      const looks = `if (Bun.which('rg')) process.exit(6)\n${answerFromMock}`
      expect((await smokeBinary(fakeBinary('looks-for-rg', looks), 20_000)).detail).toBe('answered (1 request(s) to the mock)')
    } finally {
      process.env.PATH = path
    }
  })

  test('fails one whose ripgrep did not run, and shows what the search said', async () => {
    const result = await run('no-ripgrep', `'smaller'`, `'ENOEXEC: posix_spawn rg'`)
    expect(result.ok).toBe(false)
    expect(result.detail).toMatch(/ripgrep: the search did not find the word: .*ENOEXEC: posix_spawn rg/)
  })

  test('asks for the vendored tools when there are none beside the binary', async () => {
    const result = await smokeBinary(fakeBinary('bare', answerFromMock), 20_000, 'vendored')
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('run vendor:ripgrep and vendor:sharp first')
  })
})

test('bedrockStream frames decode to the Messages events, one chunk each', () => {
  const codec = new EventStreamCodec(
    bytes => new TextDecoder().decode(bytes),
    text => new TextEncoder().encode(text),
  )
  const bytes = bedrockStream('hello')
  const events: Array<Record<string, any>> = []
  let at = 0
  while (at < bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0)
    const message = codec.decode(bytes.subarray(at, at + length))
    expect(message.headers[':event-type']?.value).toBe('chunk')
    const { bytes: b64 } = JSON.parse(new TextDecoder().decode(message.body)) as { bytes: string }
    events.push(JSON.parse(Buffer.from(b64, 'base64').toString()))
    at += length
  }
  expect(events.map(e => e.type)).toEqual([
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ])
  expect(events[2]!.delta.text).toBe('hello')
})

test('converseStream frames are the Converse events, in order', () => {
  const codec = new EventStreamCodec(
    bytes => new TextDecoder().decode(bytes),
    text => new TextEncoder().encode(text),
  )
  const bytes = converseStream('hello')
  const types: string[] = []
  let at = 0
  while (at < bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0)
    const message = codec.decode(bytes.subarray(at, at + length))
    types.push(String(message.headers[':event-type']?.value))
    if (types.length === 2) expect(JSON.parse(new TextDecoder().decode(message.body)).delta.text).toBe('hello')
    at += length
  }
  expect(types).toEqual(['messageStart', 'contentBlockDelta', 'contentBlockStop', 'messageStop', 'metadata'])
})
