/**
 * smoke:binary — boots a compiled binary all the way to one answered request.
 *
 * `--version` and `--help` are answered by the entry's fast path, before the
 * main chunk loads, so a binary that dies at startup still passes both. #310
 * did: the SDK started importing a package `build.ts` kept in `external`, the
 * standalone binary could not resolve it, and `-p` crashed in `enableConfigs`
 * while `--version` exited 0. This runs one `-p` against a local mock of the
 * Messages API and passes only if the text the mock streamed comes back.
 *
 * Usage:
 *   bun run smoke:binary dist/bin/<platform>/claudin[.exe]
 *
 * The binary runs as a copy in a temp dir, from a temp cwd and with a fresh
 * CLAUDIN_CONFIG_DIR, because that is where a user's binary runs: nowhere near
 * the checkout's node_modules, and with no config of this machine. The config
 * and env are the ones src/agent/cache/__testutils__/mockAnthropic.ts gives
 * the wire e2e: an env ANTHROPIC_API_KEY alone answers "Not logged in".
 *
 * A second lane runs the same round trip through a Bedrock profile, because
 * the AWS SDK is a dependency of its own the binary has to carry: it crashed
 * with `undefined is not a constructor (evaluating 'new AnthropicBedrock2(…)')`
 * while the Node bundle answered, and `--version` and the first lane passed.
 * The mock answers in AWS event-stream frames, and the credentials come from
 * the environment through the SDK's default chain, its other dependency.
 * A third lane runs a non-Claude Bedrock model, which goes through Converse
 * on the SDK's own client instead (src/providers/shims/bedrockConverse/).
 *
 * The last lane has the model read an image too large to send and search for a
 * word, with no `rg` on PATH. ripgrep and sharp ship in vendor/ beside the
 * binary, and nothing else runs the copies a user gets: a sharp that does not
 * load leaves only a line in the log.
 */

import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { EventStreamCodec } from '@smithy/eventstream-codec'

const DEFAULT_TIMEOUT_MS = 90_000
/** The session running this leaks its own; they would pick the provider. */
const HOST_ENV_RE = /^(?:CLAUDECODE$|CLAUDE_CODE_|_?CLAUDIN_|ANTHROPIC_|GIT_|AWS_)/

export type SmokeLane = 'anthropic' | 'bedrock' | 'converse' | 'vendored'
export const SMOKE_LANES: readonly SmokeLane[] = ['anthropic', 'bedrock', 'converse', 'vendored']

const BEDROCK_MODEL = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'
const CONVERSE_MODEL = 'us.amazon.nova-micro-v1:0'

type ToolUse = { id: string; name: string; input: Record<string, unknown> }

function messagesEvents(text: string, toolUses: ToolUse[] = []): Array<Record<string, unknown>> {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_smoke',
        type: 'message',
        role: 'assistant',
        model: 'claude-smoke',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    ...toolUses.flatMap(({ input, ...use }, i) => [
      { type: 'content_block_start', index: i + 1, content_block: { type: 'tool_use', ...use, input: {} } },
      {
        type: 'content_block_delta',
        index: i + 1,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
      },
      { type: 'content_block_stop', index: i + 1 },
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: toolUses.length > 0 ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]
}

function messagesStream(text: string, toolUses?: ToolUse[]): string {
  return messagesEvents(text, toolUses)
    .map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`)
    .join('')
}

const utf8 = new TextEncoder()
const eventStream = new EventStreamCodec(
  bytes => new TextDecoder().decode(bytes),
  text => utf8.encode(text),
)

function eventFrames(events: Array<[type: string, body: object]>): Uint8Array {
  const frames = events.map(([type, body]) =>
    eventStream.encode({
      headers: {
        ':event-type': { type: 'string', value: type },
        ':content-type': { type: 'string', value: 'application/json' },
        ':message-type': { type: 'string', value: 'event' },
      },
      body: utf8.encode(JSON.stringify(body)),
    }),
  )
  const out = new Uint8Array(frames.reduce((n, f) => n + f.length, 0))
  let at = 0
  for (const frame of frames) {
    out.set(frame, at)
    at += frame.length
  }
  return out
}

/** The same events as Bedrock's invoke-with-response-stream sends them: one `chunk` frame each. */
export function bedrockStream(text: string): Uint8Array {
  return eventFrames(
    messagesEvents(text).map(event => ['chunk', { bytes: Buffer.from(JSON.stringify(event)).toString('base64') }]),
  )
}

/** A Converse answer as converse-stream frames it, one event per frame. */
export function converseStream(text: string): Uint8Array {
  return eventFrames([
    ['messageStart', { role: 'assistant' }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { text } }],
    ['contentBlockStop', { contentBlockIndex: 0 }],
    ['messageStop', { stopReason: 'end_turn' }],
    ['metadata', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 } }],
  ])
}

/** A blank PNG, past the 2000 px a side the API takes: sharp has to scale it down. */
function largePng(): Buffer {
  const [width, height] = [2400, 2400]
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const out = Buffer.alloc(data.length + 12)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'latin1')
    out.set(data, 8)
    out.writeUInt32BE(Bun.hash.crc32(out.subarray(4, data.length + 8)), data.length + 8)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 0], 8) // 8 bits of gray
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', new Uint8Array()),
  ])
}

type Block = { type?: string; tool_use_id?: string; content?: string | Block[]; source?: { data?: string } }

/** What the vendored tools got wrong, from what the binary sent back for each call. Null when nothing. */
function vendoredFault(blocks: Block[], image: string, word: string): string | null {
  const answered = (id: string): string =>
    JSON.stringify(blocks.find(b => b.tool_use_id === id)?.content ?? 'no answer').slice(0, 300)
  const inside = (list: Block[]): Block[] => list.flatMap(b => [b, ...(Array.isArray(b.content) ? inside(b.content) : [])])
  const sent = inside(blocks).find(b => b.type === 'image')?.source?.data
  if (sent === undefined) return `sharp: no image came back for the Read: ${answered('read')}`
  if (sent === image) return 'sharp: the image came back as it is on disk'
  if (!answered('search').includes(word)) return `ripgrep: the search did not find the word: ${answered('search')}`
  return null
}

// A crash dumps the minified source line it died on, which can be megabytes.
function tail(output: string): string {
  return output
    .trim()
    .split('\n')
    .slice(-12)
    .map(line => (line.length > 300 ? `${line.slice(0, 300)}…` : line))
    .join('\n')
}

export async function smokeBinary(
  binary: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lane: SmokeLane = 'anthropic',
): Promise<{ ok: boolean; detail: string }> {
  const answer = `smoke-${crypto.randomUUID()}`
  const vendor = join(dirname(resolve(binary)), 'vendor')
  if (lane === 'vendored' && !existsSync(vendor)) {
    return { ok: false, detail: `no ${vendor}: run vendor:ripgrep and vendor:sharp first` }
  }
  const image = largePng()
  const word = `word-${crypto.randomUUID()}`
  let requests = 0
  const onBedrock = lane === 'bedrock' || lane === 'converse'
  // The long path. A GitHub Windows runner gives the short one (RUNNER~1), and the
  // app asks for permission before it reads from a path like that.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'claudin-smoke-binary-')))
  const cwd = join(dir, 'cwd')
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method !== 'POST') return Response.json({}, { status: 404 })
      if (lane === 'anthropic' && path.endsWith('/v1/messages')) {
        requests++
        return new Response(messagesStream(answer), {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (lane === 'vendored' && path.endsWith('/v1/messages')) {
        requests++
        const body = (await req.json()) as { tools?: unknown[]; messages: Array<{ content: string | Block[] }> }
        const blocks = body.messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))
        const calls: ToolUse[] = [
          { id: 'read', name: 'Read', input: { file_path: join(cwd, 'large.png') } },
          { id: 'search', name: 'Grep', input: { pattern: 'word-', path: cwd, output_mode: 'content' } },
        ]
        // A side query (the session title) comes with no tools.
        const stream = !body.tools?.length
          ? messagesStream('ok')
          : blocks.some(b => b.type === 'tool_result')
            ? messagesStream(vendoredFault(blocks, image.toString('base64'), word) ?? answer)
            : messagesStream('looking', calls)
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (lane === 'bedrock' && path.endsWith('/invoke-with-response-stream')) {
        requests++
        return new Response(bedrockStream(answer), {
          headers: { 'content-type': 'application/vnd.amazon.eventstream' },
        })
      }
      if (lane === 'converse' && path.endsWith('/converse-stream')) {
        requests++
        return new Response(converseStream(answer), {
          headers: { 'content-type': 'application/vnd.amazon.eventstream' },
        })
      }
      // A side query (the session title) asks for one whole message.
      if (onBedrock && path.endsWith('/invoke')) {
        return Response.json({
          id: 'msg_smoke_side',
          type: 'message',
          role: 'assistant',
          model: BEDROCK_MODEL,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }
      return Response.json({}, { status: 404 })
    },
  })
  try {
    const copy = join(dir, basename(binary))
    copyFileSync(resolve(binary), copy)
    if (process.platform !== 'win32') chmodSync(copy, 0o755)
    const configDir = join(dir, 'config')
    mkdirSync(cwd)
    mkdirSync(configDir)
    if (lane === 'vendored') {
      cpSync(vendor, join(dir, 'vendor'), { recursive: true })
      writeFileSync(join(cwd, 'large.png'), image)
      writeFileSync(join(cwd, 'notes.txt'), `${word}\n`)
    }
    const baseUrl = `http://127.0.0.1:${server.port}`
    const model = lane === 'bedrock' ? BEDROCK_MODEL : lane === 'converse' ? CONVERSE_MODEL : 'claude-smoke'
    const profile =
      onBedrock
        ? { id: 'smoke-binary', name: 'smoke-binary mock', provider: 'bedrock', baseUrl, model }
        : {
            id: 'smoke-binary',
            name: 'smoke-binary mock',
            provider: 'anthropic',
            baseUrl,
            model,
            apiKey: 'sk-smoke',
          }
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        providerProfiles: [profile],
        activeProviderProfileId: profile.id,
        hasCompletedOnboarding: true,
      }),
    )

    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || HOST_ENV_RE.test(k)) continue
      // An `rg` of the system would answer for the vendored one.
      const hasRipgrep = (path: string) => ['rg', 'rg.exe'].some(name => existsSync(join(path, name)))
      env[k] = k.toUpperCase() === 'PATH' ? v.split(delimiter).filter(path => !hasRipgrep(path)).join(delimiter) : v
    }
    const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1', 'localhost']
      .filter(Boolean)
      .join(',')

    const child = Bun.spawn(
      [
        copy,
        '-p',
        'hi',
        '--model',
        model,
        '--tools',
        lane === 'vendored' ? 'Read,Grep' : '',
        '--strict-mcp-config',
        '--max-turns',
        lane === 'vendored' ? '2' : '1',
        '--no-session-persistence',
      ],
      {
        cwd,
        env: {
          ...env,
          CLAUDIN_CONFIG_DIR: configDir,
          ...(onBedrock
            ? {
                ANTHROPIC_BEDROCK_BASE_URL: baseUrl,
                AWS_REGION: 'us-east-1',
                AWS_ACCESS_KEY_ID: 'AKIDSMOKE',
                AWS_SECRET_ACCESS_KEY: 'smoke-secret',
              }
            : { ANTHROPIC_BASE_URL: baseUrl }),
          DISABLE_AUTOUPDATER: '1',
          NO_PROXY: noProxy,
          no_proxy: noProxy,
        },
        // stdin closed: headless waits 3s for stdin data it will never get.
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)

    if (code === 0 && stdout.includes(answer)) {
      return { ok: true, detail: `answered (${requests} request(s) to the mock)` }
    }
    const why = timedOut
      ? `timed out after ${timeoutMs} ms`
      : code === 0
        ? 'exit 0 without the mock’s answer'
        : `exit ${code}`
    return {
      ok: false,
      detail: `${why}, ${requests} request(s) to the mock\n--- stdout\n${tail(stdout)}\n--- stderr\n${tail(stderr)}`,
    }
  } finally {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (import.meta.main) {
  const binary = process.argv[2]
  if (!binary) {
    console.error('Usage: bun run smoke:binary <path-to-compiled-binary>')
    process.exit(2)
  }
  let ok = true
  for (const lane of SMOKE_LANES) {
    const result = await smokeBinary(binary, DEFAULT_TIMEOUT_MS, lane)
    console.log(`${result.ok ? '✓' : '✗'} smoke:binary ${binary} (${lane}): ${result.detail}`)
    ok &&= result.ok
  }
  process.exit(ok ? 0 : 1)
}
