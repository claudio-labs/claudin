import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extract, parseBody, renderContents, requestOf, runExtraction, systemParts, toolDeclarations, type Seen } from './extract-antigravity-prompt.ts'

const tool = (name: string) => ({
  name,
  description: `${name} does a thing`,
  parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } }, required: ['Path'] },
})

/** The Gemini request, as `request` of the Code Assist envelope. */
function request(): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: 'You are agy.' }, { text: '## Environment' }] },
    tools: [{ functionDeclarations: [tool('read_file'), tool('run_command')] }, { googleSearch: {} }],
    contents: [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }, { text: '<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { Path: 'a' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { output: 'a' } } }] },
    ],
    generationConfig: { maxOutputTokens: 262144 },
    labels: { trajectory_source: 'CORTEX_TRAJECTORY_SOURCE_CLI' },
  }
}

/** What agy posts to v1internal:streamGenerateContent. */
function envelope(): Record<string, unknown> {
  return { project: 'aicode-consumers', requestId: 'agent/cascade/1/traj/1', model: 'gemini-stub', userAgent: 'antigravity', requestType: 'agent', request: request() }
}

function seen(): Seen {
  return { path: '/v1internal:streamGenerateContent', host: 'daily-cloudcode-pa.googleapis.com', headers: { 'user-agent': 'agy' }, body: envelope() }
}

describe('requestOf / systemParts / toolDeclarations / renderContents', () => {
  test('the envelope is unwrapped, a bare request is not', () => {
    const full = envelope()
    expect(requestOf(full)).toBe(full.request)
    const bare = request()
    expect(requestOf(bare)).toBe(bare)
  })

  test('the system parts come from systemInstruction, a string included', () => {
    expect(systemParts(envelope()).map(p => p.text)).toEqual(['You are agy.', '## Environment'])
    expect(systemParts({ systemInstruction: 'plain' })).toEqual([{ text: 'plain' }])
    expect(systemParts({ request: {} })).toEqual([])
  })

  test('only the functionDeclarations are tools; googleSearch is not one', () => {
    expect(toolDeclarations(envelope()).map(t => t.name)).toEqual(['read_file', 'run_command'])
    expect(toolDeclarations({}).length).toBe(0)
  })

  test('text parts render as text, calls and results as JSON, one header per content entry', () => {
    const text = renderContents(envelope())
    expect(text.split('\n')[0]).toBe('===== contents[0] role=user =====')
    expect(text).toContain('<USER_REQUEST>\nhi\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>')
    expect(text).toContain('===== contents[1] role=model =====\n{"functionCall":{"name":"read_file"')
    expect(text).toContain('===== contents[2] role=user =====\n{"functionResponse"')
  })
})

describe('extract', () => {
  const info = { version: '9.9.9', bin: 'agy', mode: 'print' as const }

  test('joins the system parts with a blank line and measures each tool', () => {
    const e = extract(seen(), seen(), [], info)
    expect(e.system).toBe('You are agy.\n\n## Environment')
    expect(e.meta.model).toBe('gemini-stub')
    expect(e.meta.requestType).toBe('agent')
    expect(e.meta.systemChars).toBe(e.system.length)
    expect(e.meta.systemSha256).toHaveLength(64)
    expect(e.meta.systemParts).toEqual([
      { index: 0, chars: 12, firstLine: 'You are agy.' },
      { index: 1, chars: 14, firstLine: '## Environment' },
    ])
    expect(e.tools.map(t => t.name)).toEqual(['read_file', 'run_command'])
    expect(e.meta.otherToolKinds).toEqual(['googleSearch'])
    expect((e.meta.tools as { name: string; schemaChars: number }[])[0]).toMatchObject({ name: 'read_file', descriptionChars: 22, schemaChars: 77 })
  })

  test('lists the side calls, and a model call without tools as such', () => {
    const main = seen()
    const title: Seen = { ...seen(), body: { contents: [{ role: 'user', parts: [] }], systemInstruction: { parts: [{ text: 'title' }] } } }
    const load: Seen = { path: '/v1internal:loadCodeAssist', host: null, headers: {}, body: { metadata: {} } }
    const e = extract(main, main, [load, main, title], info)
    expect(e.meta.otherRequests).toEqual([
      { path: '/v1internal:loadCodeAssist', kind: 'side', tools: 0 },
      { path: '/v1internal:streamGenerateContent', kind: 'model call without tools', tools: 0 },
    ])
  })

  test('takes the tools from the last request', () => {
    const first = seen()
    const last = seen()
    ;((last.body as { request: { tools: unknown[] } }).request.tools).push({ functionDeclarations: [tool('write_file')] })
    const e = extract(first, last, [first, last], info)
    expect(e.tools.map(t => t.name)).toEqual(['read_file', 'run_command', 'write_file'])
    expect(e.system).toBe('You are agy.\n\n## Environment')
  })

  test('systemSha256 blanks the conversation id the system text carries', () => {
    const withId = (id: string) => {
      const s = seen()
      ;((s.body as { request: { systemInstruction: { parts: unknown[] } } }).request.systemInstruction.parts).push({ text: `Conversation ID: ${id}` })
      return s
    }
    const a = extract(withId('11111111-1111-4111-8111-111111111111'), withId('11111111-1111-4111-8111-111111111111'), [], info)
    const b = extract(withId('22222222-2222-4222-8222-222222222222'), withId('22222222-2222-4222-8222-222222222222'), [], info)
    expect(a.system).not.toBe(b.system)
    expect(a.meta.systemSha256).toBe(b.meta.systemSha256)
  })
})

// A stand-in for `agy -p`: answers --version, makes the Code Assist calls the real CLI
// makes before the model call and stops when one fails, then posts the model call gzipped,
// as agy 1.6.0 does under the account flag gzip-request-min-bytes.
const FAKE_AGY = `#!/usr/bin/env bun
if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0) }
const base = process.env.AGY_STUB_URL
const post = async (path, body, gzip = false) => {
  const headers = { 'content-type': 'application/json', ...(gzip && { 'content-encoding': 'gzip' }) }
  const json = JSON.stringify(body)
  const res = await fetch(base + path, { method: 'POST', headers, body: gzip ? Bun.gzipSync(json) : json })
  return res.text()
}
const loaded = await post('/v1internal:loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } })
if (!loaded.includes('currentTier')) { console.error('loadCodeAssist: ' + loaded); process.exit(3) }
const models = await post('/v1internal:fetchAvailableModels', { project: 'aicode-consumers' })
if (!models.includes('defaultAgentModelId')) { console.error('fetchAvailableModels: ' + models.slice(0, 200)); process.exit(4) }
const experiments = await post('/v1internal:listExperiments', { project: 'aicode-consumers' })
if (!experiments.includes('"experimentIds"')) { console.error('listExperiments: ' + experiments.slice(0, 200)); process.exit(6) }
const reply = await post('/v1internal:streamGenerateContent?alt=sse', ${JSON.stringify(envelope())}, true)
if (!reply.includes('"finishReason":"STOP"') || !reply.includes('"text":"ok"')) { console.error('stream: ' + reply.slice(0, 200)); process.exit(5) }
console.log(JSON.stringify({ result: 'ok' }))
`

describe('parseBody', () => {
  const body = { model: 'gemini-stub', request: { contents: [] } }
  const plain = new TextEncoder().encode(JSON.stringify(body))

  test('reads a gzipped body and a plain one', () => {
    expect(parseBody(Bun.gzipSync(plain), 'gzip')).toEqual(body)
    expect(parseBody(plain, null)).toEqual(body)
  })

  test('gives null for a body it cannot read', () => {
    expect(parseBody(plain, 'gzip')).toBeNull()
    expect(parseBody(new TextEncoder().encode('not json'), null)).toBeNull()
  })
})

describe('runExtraction against a fake agy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'extract-agy-test-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const bin = join(dir, 'fake-agy')
  writeFileSync(bin, FAKE_AGY)
  chmodSync(bin, 0o755)
  const experiments = join(dir, 'list-experiments.json')
  writeFileSync(experiments, JSON.stringify({ experimentIds: [1], flags: [{ name: 'enable-update-steps-tool', boolValue: true }] }))

  test('answers the side calls from the fixtures and the saved experiments, records the model call and writes every file', async () => {
    const out = join(dir, 'out')
    const { extraction } = await runExtraction({
      bin,
      out,
      model: null,
      effort: null,
      agentMode: null,
      prompt: 'hi',
      timeoutSecs: 20,
      mode: 'print',
      mitmdump: false,
      experiments,
    })

    expect(extraction.meta.antigravity).toBe('9.9.9')
    expect(extraction.meta.toolCount).toBe(2)
    expect(extraction.meta.passthroughRequests).toEqual([])
    expect(extraction.meta.otherRequests).toEqual([
      { path: '/v1internal:loadCodeAssist', kind: 'side', tools: 0 },
      { path: '/v1internal:fetchAvailableModels', kind: 'side', tools: 0 },
      { path: '/v1internal:listExperiments', kind: 'side', tools: 0 },
    ])
    for (const file of ['system.txt', 'messages.txt', 'tools.json', 'request.json', 'meta.json', 'tools/read_file.txt', 'tools/read_file.schema.json']) {
      expect(existsSync(join(out, file))).toBe(true)
    }
    expect(readFileSync(join(out, 'system.txt'), 'utf8')).toBe('You are agy.\n\n## Environment')
    expect(readFileSync(join(out, 'messages.txt'), 'utf8')).toContain('role=user')
    expect(readFileSync(join(out, 'tools', 'read_file.schema.json'), 'utf8')).toContain('"type": "OBJECT"')
    const written = JSON.parse(readFileSync(join(out, 'request.json'), 'utf8'))
    expect(written.request.labels.trajectory_source).toBe('CORTEX_TRAJECTORY_SOURCE_CLI')
    expect(written.model).toBe('gemini-stub')
  })
})
