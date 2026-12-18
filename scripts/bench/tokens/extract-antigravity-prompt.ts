#!/usr/bin/env bun
// Extract agy's (the Google Antigravity CLI) system prompt and tool definitions from the
// wire, one file each, in the layout of extract-claude-code-prompt.ts — so the two diff
// against each other and against claudin's (dump-system-prompt.ts is that side).
//
//   bun scripts/bench/tokens/extract-antigravity-prompt.ts [--out=DIR] [--mode=print|interactive]
//        [--model=ID] [--effort=LEVEL] [--agent-mode=plan|auto|accept-edits] [--cwd=DIR] [--bin=PATH | $AGY_BIN]
//        [--prompt=TEXT] [--timeout=SECS] [--mitmdump=PATH] [--ca-cert=PEM]
//        [--passthrough=/v1internal:listExperiments,/v1internal:fetchAdminControls] [--experiments=FILE]
//        [--env=NAME=VALUE ...]
//   diff -ru <claudeDir> <agyDir>
//
// How: agy has no base-URL override — daily-cloudcode-pa.googleapis.com is compiled in —
// so the stub sits behind mitmproxy. The script starts the stub (the Code Assist routes,
// answered from the sanitized captures under antigravity/__fixtures__; streamGenerateContent
// is recorded and answered with a canned "ok"), starts `mitmdump -s
// antigravity-mitm-route.py` to retarget the Code Assist host at the stub and answer every
// other host but the OAuth ones, and runs agy with HTTPS_PROXY and SSL_CERT_FILE pointed at
// that (Go reads both). The model call never leaves the machine. What can reach Google is
// the login's token refresh: agy signs in with the developer's own Google account, and
// there is no stub key for that. It costs no quota.
//
// `--passthrough` sends named Code Assist routes upstream with the login instead of the
// stub. The stub answers listExperiments with `{}` and fetchAdminControls with a 404; the
// account's real listExperiments (89 experiment ids and several hundred named flags) is a
// gate. With it, agy 1.5.20 sends 21.1k chars of system instead of 9.5k — the sections
// terminal_sandbox, conversation_transcript, subagents and skills appear — and 15 tools
// instead of 10: update_steps, invoke_subagent, define_subagent, manage_subagents,
// run_workflow and swarm come in, generate_image goes. fetchAdminControls answers `{}`.
// The exchanges land in passthrough.json, bodies only; `--experiments=FILE` feeds that
// listExperiments body back to the stub, so the account's prompt reproduces offline.
//
// Modes. `print` (default) runs `agy -p`. `interactive` drives the real TUI on a pty —
// Bun's `terminal` spawn option, POSIX only — waits for the screen to go quiet and types
// the prompt. Whether the two prompts differ is for the two systemSha256 values to say.
//
// What the extraction is and is not:
//   - It runs from a fixed temp cwd, but with the developer's own ~/.gemini: agy reads
//     the login, the settings, the skills and the trusted workspaces from there, so the
//     prompt can name them. Those names are part of what was extracted, not noise.
//   - Code Assist wraps the Gemini request: `{project, requestId, model, requestType,
//     request: {contents, systemInstruction, tools…}}`. request.json is the envelope as
//     sent; everything else is read from `request`. Its `systemInstruction` is the system
//     prompt. `contents[0]` is the user's prompt wrapped in <USER_REQUEST>, followed by
//     <ADDITIONAL_METADATA> (the local time) — the text the model reads that `system` does
//     not hold is in messages.txt, as in the Claude layout.
//   - Tools are Gemini functionDeclarations, all sent up front (no ToolSearch round trip):
//     tools/<name>.txt holds the description, tools/<name>.schema.json the `parameters`
//     schema, with Gemini's type names (OBJECT, STRING, INTEGER, ARRAY).
//   - A generateContent call without tools (a title or a summary, say) is a side request:
//     listed in meta.json, not written out.
//   - The conversation id is in the system text (`Conversation ID`, the artifact
//     directory) and in `labels` with the cascade, trajectory and request ids — all
//     different on every run. systemSha256 blanks the ids; system.txt keeps them.
//   - agy logs the run under ~/.gemini/antigravity-cli/ (conversations, brain) like any
//     other session; --log-file only moves the log.
//
// Layout under --out (default: <tmpdir>/antigravity-prompt-<version>-<mode>): the Claude
// Code script's — system.txt, messages.txt, tools.json, tools/<name>.txt,
// tools/<name>.schema.json, request.json, meta.json.
//
// Nothing extracted belongs in this repo: it is Google's text. Keep it in the temp dir,
// or diff and quote only what a finding needs.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import availableModels from 'src/providers/shims/gemini/antigravity/__fixtures__/available-models.json'
import loadCodeAssist from 'src/providers/shims/gemini/antigravity/__fixtures__/load-code-assist.json'
import quotaSummary from 'src/providers/shims/gemini/antigravity/__fixtures__/quota-summary.json'

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const DEFAULT_PROMPT = 'Reply with the single word ok.'
const DEFAULT_TIMEOUT_SECS = 90
/** Fixed paths: the cwd is in the prompt, so a random one makes every run differ. */
const SCRATCH = join(tmpdir(), 'agy-extract')
const WORK_DIR = join(SCRATCH, 'work')
const ADDON = join(import.meta.dir, 'antigravity-mitm-route.py')
const DEFAULT_CA = join(homedir(), '.mitmproxy', 'mitmproxy-ca-cert.pem')
/**
 * The UA names the version, the client id and the auth method; the bearer token stays in Authorization.
 * The encoding shows which calls go out compressed.
 */
const RECORDED_HEADERS = ['user-agent', 'content-encoding']
/** The one environment a run inherits; everything else could steer the prompt (ANTIGRAVITY_*, GOOGLE_*). */
const INHERITED_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_RUNTIME_DIR']

export type Seen = { path: string; host: string | null; headers: Record<string, string>; body: Json | null }

// ---------------------------------------------------------------------------
// The stub
// ---------------------------------------------------------------------------

/** The calls agy makes before the model call, answered from the sanitized captures. */
const FIXTURE_ROUTES: Record<string, string> = {
  '/v1internal:loadCodeAssist': JSON.stringify(loadCodeAssist),
  '/v1internal:fetchAvailableModels': JSON.stringify(availableModels),
  '/v1internal:retrieveUserQuotaSummary': JSON.stringify(quotaSummary),
}
const JSON_ROUTES: Record<string, Json> = {
  '/v1internal:fetchUserInfo': { userSettings: { telemetryEnabled: false }, regionCode: 'BR' },
  '/v1internal:listExperiments': {},
}

const isGenerateContentPath = (path: string): boolean =>
  path === '/v1internal:streamGenerateContent' || path === '/v1internal:generateContent'

/** One SSE event of a Code Assist stream, in the shape of the captures' `events`. */
function sseEvent(model: string, parts: Json[], finishReason?: string): string {
  const event = {
    response: {
      candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2, thoughtsTokenCount: 0 },
      modelVersion: model,
      responseId: 'stub',
    },
    traceId: 'stub',
    metadata: {},
  }
  return `data: ${JSON.stringify(event)}\r\n\r\n`
}

/** A request body as JSON. Under the account's flags agy 1.6.0 gzips the model call's body; the side calls stay plain. */
export function parseBody(raw: Uint8Array, encoding: string | null): unknown {
  try {
    const bytes = encoding === 'gzip' ? Bun.gunzipSync(raw) : raw
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

/** Records every POST — the side calls with their bodies, the model call with its — and answers like Google would. */
export function startStub(experiments?: string | null): { url: string; seen: Seen[]; close(): void } {
  const seen: Seen[] = []
  const fixtureRoutes: Record<string, string> = { ...FIXTURE_ROUTES }
  // The real listExperiments is the gate: with the account's flags the prompt gains
  // terminal_sandbox, conversation_transcript, subagents and skills, and six tools.
  if (experiments !== null && experiments !== undefined) fixtureRoutes['/v1internal:listExperiments'] = experiments
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      const headers: Record<string, string> = {}
      for (const name of RECORDED_HEADERS) {
        const value = req.headers.get(name)
        if (value !== null) headers[name] = value
      }
      const json = (body: Json | string, status = 200) =>
        new Response(typeof body === 'string' ? body : JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })

      if (req.method !== 'POST') {
        return json({ error: { code: 405, status: 'METHOD_NOT_ALLOWED', message: 'stub' } }, 405)
      }
      const parsed = parseBody(new Uint8Array(await req.arrayBuffer()), req.headers.get('content-encoding'))
      const body = isRecord(parsed) ? parsed : null
      seen.push({
        path,
        host: req.headers.get('x-agy-original-host') ?? req.headers.get('host'),
        headers,
        body,
      })

      if (fixtureRoutes[path] !== undefined) return json(fixtureRoutes[path])
      if (JSON_ROUTES[path] !== undefined) return json(JSON_ROUTES[path])
      if (!isGenerateContentPath(path)) {
        return json({ error: { code: 404, status: 'NOT_FOUND', message: `stub has no route for ${path}` } }, 404)
      }

      const model = typeof body?.model === 'string' ? body.model : 'agy-stub'
      const stream = sseEvent(model, [{ text: 'ok' }]) + sseEvent(model, [{ text: '' }], 'STOP')
      if (url.searchParams.get('alt') !== 'sse') return json(JSON.parse(sseEvent(model, [{ text: 'ok' }], 'STOP')).response)
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, seen, close: () => void server.stop(true) }
}

// ---------------------------------------------------------------------------
// Reading the body
// ---------------------------------------------------------------------------

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const textOf = (part: Json): string => (typeof part.text === 'string' ? part.text : '')
/** The system text names the conversation (`Conversation ID`, the artifact directory); blanked before hashing, two runs of one version hash the same. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * Code Assist wraps the Gemini request: `{project, requestId, model, userAgent, requestType,
 * request: {contents, systemInstruction, tools…}}`. The inner request is what the model sees;
 * a bare one comes back as is.
 */
export function requestOf(body: Json): Json {
  return isRecord(body.request) ? body.request : body
}

/** `systemInstruction` is a string or `{role, parts: [{text}]}`; both come back as parts. */
export function systemParts(body: Json): Json[] {
  const request = requestOf(body)
  if (typeof request.systemInstruction === 'string') return [{ text: request.systemInstruction }]
  const instruction = request.systemInstruction
  if (!isRecord(instruction) || !Array.isArray(instruction.parts)) return []
  return instruction.parts.filter(isRecord)
}

/** Every functionDeclaration of every tool as sent — the Gemini form of Claude's `{name, description, input_schema}`. */
export function toolDeclarations(body: Json): Json[] {
  const tools = Array.isArray(requestOf(body).tools) ? requestOf(body).tools : []
  return tools
    .filter(isRecord)
    .flatMap(t => (Array.isArray(t.functionDeclarations) ? t.functionDeclarations : []).filter(isRecord))
}

/** Tool entries that are not function declarations (googleSearch, codeExecution…): named in meta, not written out. */
const otherToolKinds = (body: Json): string[] => {
  const tools = Array.isArray(requestOf(body).tools) ? requestOf(body).tools : []
  return [...new Set(tools.filter(isRecord).flatMap(t => Object.keys(t).filter(k => k !== 'functionDeclarations')))]
}

/** A model call with tools is the agent's; one without (a title, a summary) is a side request. */
const isMain = (s: Seen): boolean => s.body !== null && toolDeclarations(s.body).length > 0

/** Every agent model call, in order; the first is the model's first look at the session. */
export const mainRequests = (seen: readonly Seen[]): Seen[] => seen.filter(isMain)

function partsText(parts: unknown): string {
  if (typeof parts === 'string') return parts
  if (!Array.isArray(parts)) return JSON.stringify(parts)
  return parts.map(p => (isRecord(p) && typeof p.text === 'string' ? p.text : JSON.stringify(p))).join('\n\n')
}

/** Every content entry the request carries: the wrapped user request, the metadata after it, the calls and results of earlier turns. */
export function renderContents(body: Json): string {
  const contents = Array.isArray(requestOf(body).contents) ? requestOf(body).contents.filter(isRecord) : []
  return contents.map((c, i) => `===== contents[${i}] role=${String(c.role)} =====\n${partsText(c.parts)}`).join('\n\n')
}

const toolName = (tool: Json): string => (typeof tool.name === 'string' ? tool.name : '<unnamed>')
const fileSafe = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '_')

export type Extraction = { system: string; messages: string; tools: Json[]; meta: Json }

/** `first` gives the system prompt and contents; `last` the tools, in case a later turn sends more. */
export function extract(
  first: Seen,
  last: Seen,
  seen: readonly Seen[],
  info: { version: string; bin: string; mode: Mode; passthrough?: Json[] },
): Extraction {
  const envelope = first.body ?? {}
  const request = requestOf(envelope)
  const parts = systemParts(envelope)
  const system = parts.map(textOf).join('\n\n')
  const tools = toolDeclarations(last.body ?? {})

  const sides = seen
    .filter(s => s !== first && s !== last)
    .map(s => ({
      path: s.path,
      kind: isGenerateContentPath(s.path) ? (isMain(s) ? 'model call' : 'model call without tools') : 'side',
      tools: s.body ? toolDeclarations(s.body).length : 0,
    }))

  const meta: Json = {
    antigravity: info.version,
    bin: info.bin,
    mode: info.mode,
    model: envelope.model ?? null,
    requestType: envelope.requestType ?? null,
    project: envelope.project ?? null,
    headers: first.headers,
    generationConfig: request.generationConfig ?? null,
    labels: request.labels ?? null,
    systemChars: system.length,
    systemSha256: sha256(system.replace(UUID_RE, '<uuid>')),
    systemParts: parts.map((p, index) => ({
      index,
      chars: textOf(p).length,
      firstLine: textOf(p).split('\n', 1)[0]?.slice(0, 100) ?? '',
    })),
    toolCount: tools.length,
    otherToolKinds: otherToolKinds(last.body ?? {}),
    tools: tools.map(t => ({
      name: toolName(t),
      descriptionChars: typeof t.description === 'string' ? t.description.length : 0,
      schemaChars: JSON.stringify(t.parameters ?? {}).length,
      sha256: sha256(JSON.stringify(t)),
    })),
    otherRequests: sides,
    passthroughRequests: (info.passthrough ?? []).map(p => ({ path: p.path ?? null, status: p.status ?? null })),
  }
  return { system, messages: renderContents(envelope), tools, meta }
}

export function writeExtraction(out: string, first: Seen, e: Extraction): void {
  mkdirSync(join(out, 'tools'), { recursive: true })
  writeFileSync(join(out, 'system.txt'), e.system)
  writeFileSync(join(out, 'messages.txt'), `${e.messages}\n`)
  writeFileSync(join(out, 'tools.json'), `${JSON.stringify(e.tools, null, 2)}\n`)
  for (const tool of e.tools) {
    const file = fileSafe(toolName(tool))
    writeFileSync(join(out, 'tools', `${file}.txt`), typeof tool.description === 'string' ? tool.description : '')
    writeFileSync(join(out, 'tools', `${file}.schema.json`), `${JSON.stringify(tool.parameters ?? {}, null, 2)}\n`)
  }
  writeFileSync(join(out, 'request.json'), `${JSON.stringify(first.body, null, 2)}\n`)
  writeFileSync(join(out, 'meta.json'), `${JSON.stringify(e.meta, null, 2)}\n`)
}

// ---------------------------------------------------------------------------
// Running agy
// ---------------------------------------------------------------------------

async function agyVersion(bin: string): Promise<string> {
  const proc = Bun.spawn([bin, '--version'], { stdout: 'pipe', stderr: 'pipe' })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return text.trim() || 'unknown'
}

export type Mode = 'interactive' | 'print'

export type Options = {
  bin: string
  out: string | null
  model: string | null
  effort: string | null
  agentMode: string | null
  prompt: string
  timeoutSecs: number
  mode: Mode
  /** Where agy runs: the fixed empty work dir, or a project whose config, rules and skills are part of what it sends. */
  cwd?: string
  /** Extra variables for the child, set last. */
  env?: Record<string, string>
  /** `mitmdump` to start in front of agy, `false` for none (the test's fake agy posts to the stub itself); default: the one on PATH. */
  mitmdump?: string | false
  /** The CA agy trusts for the proxy's certificates; mitmdump's own unless given another. */
  caCert?: string
  /**
   * Code Assist routes (paths) that go upstream with the login instead of the stub —
   * `/v1internal:listExperiments`, `/v1internal:fetchAdminControls` — the config calls whose
   * real answers decide what the prompt carries. Config calls, no quota.
   */
  passthrough?: string[]
  /**
   * A saved listExperiments body (passthrough.json's `resp_body`), for the stub to answer
   * that route with — the account's flags without the account, once captured.
   */
  experiments?: string
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
const TUI_BOOT_QUIET_MS = 1500
const TYPED_SETTLE_MS = 500
const SETTLE_QUIET_MS = 2500

/** A port nothing listens on: opened and closed, then handed to mitmdump. */
function freePort(): number {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const { port } = server
  server.stop(true)
  return port
}

/** The last of a log file, for the failure evidence. */
const tail = (file: string): string => {
  try {
    return `\n${file}:\n${readFileSync(file, 'utf8').slice(-1500)}`
  } catch {
    return ''
  }
}

/** The passthrough exchanges the addon logged, oldest first. */
function readPassthrough(file: string): Json[] {
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      const parsed: unknown = JSON.parse(line)
      return isRecord(parsed) ? [parsed] : []
    })
}

/** mitmdump between agy and the network: the addon retargets the Code Assist host at the stub and answers the rest. */
async function startProxy(
  mitmdump: string,
  stubUrl: string,
  logFile: string,
  passthrough: readonly string[],
  passthroughLog: string,
): Promise<{ url: string; stop(): void }> {
  const port = freePort()
  const env: Record<string, string> = {}
  for (const name of INHERITED_ENV) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  const proc = Bun.spawn(
    [mitmdump, '-q', '--listen-host', '127.0.0.1', '--listen-port', String(port), '-s', ADDON],
    {
      env: {
        ...env,
        AGY_STUB_URL: stubUrl,
        ...(passthrough.length ? { AGY_PASSTHROUGH_ROUTES: passthrough.join(','), AGY_PROXY_LOG: passthroughLog } : {}),
      },
      stdin: 'ignore',
      stdout: Bun.file(logFile),
      stderr: Bun.file(logFile),
    },
  )
  const url = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 10_000
  let up = false
  while (Date.now() < deadline && !up) {
    try {
      const conn = await Bun.connect({
        hostname: '127.0.0.1',
        port,
        socket: {
          data() {},
          error() {},
          close() {},
        },
      })
      conn.end()
      up = true
    } catch {
      await sleep(100)
    }
  }
  if (!up) {
    proc.kill()
    throw new Error(`mitmdump never listened on ${url}${tail(logFile)}`)
  }
  return { url, stop: () => void proc.kill() }
}

/** Runs agy to completion; what it printed is the failure evidence. */
async function driveChild(argv: string[], cwd: string, env: Record<string, string>, timeoutSecs: number) {
  const proc = Bun.spawn(argv, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill(), timeoutSecs * 1000)
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const code = await proc.exited
  clearTimeout(timer)
  return `agy exited ${code}\nstdout: ${stdout.slice(0, 400)}\nstderr: ${stderr.slice(0, 400)}`
}

/**
 * Runs the real TUI on a pty: waits for the screen to go quiet, types the prompt, then
 * waits until the stub has stopped hearing from it. The terminal queries the TUI opens
 * with (cursor position, colours, device type) are answered, or it reads the typed
 * prompt as their reply. The timeout is not an error by itself — whatever model calls
 * arrived are extracted.
 */
async function driveTui(argv: string[], cwd: string, env: Record<string, string>, timeoutSecs: number, prompt: string, stub: { seen: Seen[] }) {
  let screen = ''
  let lastData = Date.now()
  const decoder = new TextDecoder()
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    terminal: {
      cols: 120,
      rows: 40,
      data(terminal, data) {
        const text = decoder.decode(data)
        screen += text
        lastData = Date.now()
        if (text.includes('\x1b[6n')) terminal.write('\x1b[1;1R')
        if (text.includes('\x1b]11;?')) terminal.write('\x1b]11;rgb:2828/2828/2828\x1b\\')
        if (/(?:\x1b\[c|\x1b\[\?u)$/.test(text)) terminal.write('\x1b[?1;2c')
      },
    },
  })
  const deadline = Date.now() + timeoutSecs * 1000
  const tailText = () => `screen: ${screen.replace(ANSI_RE, '').slice(-600)}`
  try {
    if (!proc.terminal) throw new Error('no pty on this platform; use --mode=print')
    while (Date.now() - lastData < TUI_BOOT_QUIET_MS || screen === '') {
      if (Date.now() > deadline) return `TUI never went quiet\n${tailText()}`
      await sleep(200)
    }
    proc.terminal.write(prompt)
    await sleep(TYPED_SETTLE_MS)
    proc.terminal.write('\r')
    let count = 0
    let changedAt = Date.now()
    while (Date.now() < deadline) {
      await sleep(250)
      if (stub.seen.length !== count) {
        count = stub.seen.length
        changedAt = Date.now()
      }
      if (mainRequests(stub.seen).length > 0 && Date.now() - changedAt > SETTLE_QUIET_MS) break
    }
    return tailText()
  } finally {
    // An open pty keeps Bun's event loop alive after the child is gone, so close it, and make sure the child is.
    proc.kill()
    if ((await Promise.race([proc.exited, sleep(3000)])) === undefined) proc.kill('SIGKILL')
    proc.terminal?.close()
  }
}

export async function runExtraction(options: Options): Promise<{ out: string; extraction: Extraction }> {
  const version = await agyVersion(options.bin)
  const mitmdump = options.mitmdump === false ? null : (options.mitmdump ?? Bun.which('mitmdump'))
  if (options.mitmdump !== false && mitmdump === null) {
    throw new Error('mitmdump not found on PATH; install mitmproxy or pass --mitmdump=PATH')
  }
  rmSync(SCRATCH, { recursive: true, force: true })
  mkdirSync(WORK_DIR, { recursive: true })
  const experiments = options.experiments === undefined ? null : readFileSync(options.experiments, 'utf8')
  const stub = startStub(experiments)
  const proxyLog = join(SCRATCH, 'mitmdump.log')
  const passthroughLog = join(SCRATCH, 'passthrough.jsonl')
  const passthrough = options.passthrough ?? []
  const proxy =
    mitmdump === null ? null : await startProxy(mitmdump, stub.url, proxyLog, passthrough, passthroughLog)
  const cwd = options.cwd ?? WORK_DIR

  const env: Record<string, string> = {
    TERM: options.mode === 'interactive' ? 'xterm-256color' : 'dumb',
    AGY_STUB_URL: stub.url,
  }
  for (const name of INHERITED_ENV) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  if (proxy) {
    Object.assign(env, {
      HTTPS_PROXY: proxy.url,
      HTTP_PROXY: proxy.url,
      NO_PROXY: '127.0.0.1,localhost',
      SSL_CERT_FILE: options.caCert ?? DEFAULT_CA,
    })
  }
  Object.assign(env, options.env ?? {})

  const sessionArgs = [
    ...(options.model ? ['--model', options.model] : []),
    ...(options.effort ? ['--effort', options.effort] : []),
    ...(options.agentMode ? ['--mode', options.agentMode] : []),
  ]
  const logFile = join(SCRATCH, 'agy.log')
  try {
    const evidence =
      options.mode === 'interactive'
        ? await driveTui(
            // The work dir trusted for this session only: without it the TUI opens on a
            // "trust this folder?" dialog, and confirming it would write the temp dir into
            // the developer's settings.json.
            [options.bin, '--log-file', logFile, '--settings', JSON.stringify({ trustedWorkspaces: [cwd] }), ...sessionArgs],
            cwd,
            env,
            options.timeoutSecs,
            options.prompt,
            stub,
          )
        : await driveChild(
            [options.bin, '-p', options.prompt, '--output-format', 'json', '--log-file', logFile, ...sessionArgs],
            cwd,
            env,
            options.timeoutSecs,
          )

    const mains = mainRequests(stub.seen)
    const first = mains[0]
    const last = mains[mains.length - 1]
    if (!first || !last) {
      // What reached the stub, for looking at by hand: the bodies without their headers.
      if (options.out) {
        mkdirSync(options.out, { recursive: true })
        writeFileSync(join(options.out, 'seen.json'), `${JSON.stringify(stub.seen, null, 2)}\n`)
      }
      const seenLines = stub.seen
        .map(s => {
          const what = s.body ? `tools=${toolDeclarations(s.body).length} keys=${Object.keys(s.body).join(',')}` : '(unparsed)'
          return `  ${s.host ?? ''}${s.path} ${what}`
        })
        .join('\n')
      throw new Error(
        `no model call with tools reached the stub (${options.mode} mode).\nrequests seen: ${stub.seen.length}${seenLines ? `\n${seenLines}` : ''}\n${evidence}${tail(logFile)}${tail(proxyLog)}`,
      )
    }
    const passed = readPassthrough(passthroughLog)
    const extraction = extract(first, last, stub.seen, { version, bin: options.bin, mode: options.mode, passthrough: passed })
    const out = options.out ?? join(tmpdir(), `antigravity-prompt-${version.split(' ')[0]}-${options.mode}`)
    writeExtraction(out, first, extraction)
    if (passed.length) writeFileSync(join(out, 'passthrough.json'), `${JSON.stringify(passed, null, 2)}\n`)
    return { out, extraction }
  } finally {
    proxy?.stop()
    stub.close()
    rmSync(SCRATCH, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function flag(argv: readonly string[], name: string): string | null {
  const prefix = `--${name}=`
  const hit = argv.find(a => a.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : null
}

function summary(out: string, e: Extraction): string {
  const lines = [
    `Antigravity CLI ${e.meta.antigravity} · ${e.meta.mode} · model ${e.meta.model} · written to ${out}`,
    '',
    `system: ${e.meta.systemChars} chars in ${(e.meta.systemParts as unknown[]).length} part(s), sha256 ${String(e.meta.systemSha256).slice(0, 12)}`,
  ]
  for (const b of e.meta.systemParts as { index: number; chars: number; firstLine: string }[]) {
    lines.push(`  [${b.index}] ${String(b.chars).padStart(6)}  ${b.firstLine}`)
  }
  lines.push('', `tools: ${e.meta.toolCount}   (description / schema chars)`)
  const tools = e.meta.tools as { name: string; descriptionChars: number; schemaChars: number }[]
  for (const t of tools) {
    lines.push(`  ${t.name.padEnd(28)} ${String(t.descriptionChars).padStart(6)} / ${String(t.schemaChars).padStart(6)}`)
  }
  return lines.join('\n')
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const bin = flag(argv, 'bin') ?? process.env.AGY_BIN ?? Bun.which('agy')
  if (!bin) {
    console.error('agy not found on PATH; pass --bin=PATH or set AGY_BIN')
    process.exit(2)
  }
  const { out, extraction } = await runExtraction({
    bin,
    out: flag(argv, 'out'),
    model: flag(argv, 'model'),
    effort: flag(argv, 'effort'),
    agentMode: flag(argv, 'agent-mode'),
    prompt: flag(argv, 'prompt') ?? DEFAULT_PROMPT,
    timeoutSecs: Number(flag(argv, 'timeout') ?? DEFAULT_TIMEOUT_SECS),
    mode: flag(argv, 'mode') === 'interactive' ? 'interactive' : 'print',
    cwd: flag(argv, 'cwd') ?? undefined,
    mitmdump: flag(argv, 'mitmdump') ?? undefined,
    caCert: flag(argv, 'ca-cert') ?? undefined,
    passthrough: flag(argv, 'passthrough')?.split(',').filter(Boolean),
    experiments: flag(argv, 'experiments') ?? undefined,
    env: Object.fromEntries(
      argv
        .filter(a => a.startsWith('--env='))
        .map(a => a.slice('--env='.length))
        .map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
    ),
  }).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
  console.log(summary(out, extraction))
  process.exit(0)
}
