/**
 * A tools/call whose connection drops or whose reply never comes (M1, M3,
 * NEW-1 of the opencode tools+MCP round, 2026-12-12).
 *
 * The tests named by finding id pin the behavior that round settled; each
 * "control" pins a path that already worked.
 *
 * - M1: a call the server may already have run is not sent again; only a call
 *   whose own POST was answered 404/-32001 (so it never ran) is retried on a new
 *   session. Before 2026-12-12 `callTool.ts` turned any "Connection closed" over
 *   http into McpSessionExpiredError, and fetchCapabilities resent the call even
 *   when the server already ran it.
 * - NEW-1: recovering from an expiry opens one new session. Before 2026-12-12
 *   clearServerCache connected just to clean up, so one expiry cost two
 *   initializes.
 * - M3: a POST answered with an SSE stream that ends with no reply fails as soon
 *   as the stream ends, with McpRequestInterruptedError. Before 2026-12-12 it
 *   waited the whole toolTimeout.
 *
 * The servers are raw Bun/node HTTP servers on port 0, so a test counts how
 * many times the tool really ran.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Server } from 'bun'
import { createServer, type Server as NodeHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { connectToServer, getServerCacheKey } from 'src/mcp/client/connection.js'
import { McpRequestInterruptedError } from 'src/mcp/client/errors.js'
import {
  fetchCommandsForClient,
  fetchResourcesForClient,
  fetchResourceTemplatesForClient,
  fetchToolsForClient,
} from 'src/mcp/client/fetchCapabilities.js'
import type { MCPServerConnection, ScopedMcpServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import type { Tool, ToolUseContext } from 'src/tools/Tool.js'

// --- process-global state, put back after each test ----------------------------

const macroHost = globalThis as Record<string, unknown>
let savedMacro: unknown
const bunServers: Server<unknown>[] = []
const nodeServers: NodeHttpServer[] = []
const usedNames: Array<{ name: string; config: ScopedMcpServerConfig }> = []

beforeEach(() => {
  savedMacro = macroHost.MACRO
  macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
  _setSecureStorageForTesting({
    name: 'memory',
    read: () => ({}),
    readAsync: async () => ({}),
    update: () => ({ success: true }),
    delete: () => true,
  })
})

afterEach(async () => {
  for (const { name, config } of usedNames.splice(0)) {
    // Not clearServerCache: on a cache miss it connects just to clean up (NEW-1).
    const key = getServerCacheKey(name, config)
    const cached = connectToServer.cache.get(key) as Promise<MCPServerConnection> | undefined
    connectToServer.cache.delete(key)
    const connection = await cached?.catch(() => undefined)
    if (connection?.type === 'connected') await connection.cleanup().catch(() => undefined)
    fetchToolsForClient.cache.delete(name)
    fetchResourcesForClient.cache.delete(name)
    fetchResourceTemplatesForClient.cache.delete(name)
    fetchCommandsForClient.cache.delete(name)
  }
  for (const srv of bunServers.splice(0)) srv.stop(true)
  for (const srv of nodeServers.splice(0)) {
    srv.closeAllConnections()
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
  _setSecureStorageForTesting(null)
  if (savedMacro === undefined) delete macroHost.MACRO
  else macroHost.MACRO = savedMacro
})

// --- a counting Streamable HTTP server ------------------------------------------

type CallMode =
  /** M1: runs the tool, sends only a priming event (id + retry), ends the stream; resumption GETs get 404. */
  | 'run-then-drop'
  /** M1 control: the first call on the first session is refused 404/-32001 before it runs. */
  | 'expired-before-run'
  /** M3: runs the tool, answers text/event-stream, ends the stream with no event at all. */
  | 'lost-reply'
  /** M3 control: runs the tool and sends the reply on the SSE stream. */
  | 'sse-reply'

type CountingServer = {
  url: string
  /** Times the tool body ran. */
  executions: () => number
  /** tools/call POSTs that reached the server, run or not. */
  attempts: () => number
  initializes: () => number
  resumes: () => number
  /** `<method> <session>` for every request, in order. */
  log: string[]
}

const encoder = new TextEncoder()
const CALL_RESULT = { content: [{ type: 'text', text: 'charged' }] }

function sseResponse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function startCountingServer(mode: CallMode): CountingServer {
  let executions = 0
  let initializes = 0
  let resumes = 0
  let calls = 0
  const log: string[] = []
  const srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const session = req.headers.get('mcp-session-id') ?? '-'
      if (req.method === 'DELETE') {
        log.push(`DELETE ${session}`)
        return new Response(null, { status: 200 })
      }
      if (req.method === 'GET') {
        log.push(`GET ${session}${req.headers.get('last-event-id') ? ' (resume)' : ''}`)
        // A resumption after the stream dropped: the session is gone (server restarted).
        if (req.headers.get('last-event-id')) {
          resumes++
          return Response.json(
            { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } },
            { status: 404 },
          )
        }
        return new Response(null, { status: 405 })
      }
      const message = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> }
      log.push(`${message.method} ${session}`)
      if (message.id === undefined) return new Response(null, { status: 202 })
      const reply = (result: unknown, init?: ResponseInit) =>
        Response.json({ jsonrpc: '2.0', id: message.id, result }, init)
      switch (message.method) {
        case 'initialize':
          initializes++
          return reply(
            {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'counting', version: '1' },
            },
            { headers: { 'Mcp-Session-Id': `s${initializes}` } },
          )
        case 'tools/list':
          return reply({ tools: [{ name: 'charge', inputSchema: { type: 'object' } }] })
        case 'tools/call': {
          calls++
          if (mode === 'expired-before-run' && calls === 1) {
            return Response.json(
              { jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'Session not found' } },
              { status: 404 },
            )
          }
          executions++
          if (mode === 'run-then-drop' && calls === 1) {
            return sseResponse([`id: prime-1\nretry: 10\ndata: \n\n`])
          }
          if (mode === 'lost-reply') return sseResponse([])
          if (mode === 'sse-reply') {
            return sseResponse([
              `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: CALL_RESULT })}\n\n`,
            ])
          }
          return reply(CALL_RESULT)
        }
        default:
          return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
      }
    },
  })
  bunServers.push(srv)
  return {
    url: `http://127.0.0.1:${srv.port}/mcp`,
    executions: () => executions,
    attempts: () => calls,
    initializes: () => initializes,
    resumes: () => resumes,
    log,
  }
}

/**
 * A node:http server whose FIRST tools/call gets no HTTP answer at all: the
 * socket is destroyed as soon as the body arrives, so the client's POST fails
 * with a network error. Later calls run and answer.
 */
async function startSocketDropServer(): Promise<CountingServer> {
  let executions = 0
  let initializes = 0
  let calls = 0
  const log: string[] = []
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const session = String(req.headers['mcp-session-id'] ?? '-')
      if (req.method === 'GET') {
        log.push(`GET ${session}`)
        res.writeHead(405).end()
        return
      }
      if (req.method === 'DELETE') {
        log.push(`DELETE ${session}`)
        res.writeHead(200).end()
        return
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number
        method: string
        params?: Record<string, unknown>
      }
      log.push(`${message.method} ${session}`)
      if (message.id === undefined) {
        res.writeHead(202).end()
        return
      }
      const send = (body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
      }
      switch (message.method) {
        case 'initialize':
          initializes++
          send(
            {
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: message.params?.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'socket-drop', version: '1' },
              },
            },
            { 'Mcp-Session-Id': `s${initializes}` },
          )
          return
        case 'tools/list':
          send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'charge', inputSchema: { type: 'object' } }] } })
          return
        case 'tools/call':
          calls++
          if (calls === 1) {
            req.socket.destroy()
            return
          }
          executions++
          send({ jsonrpc: '2.0', id: message.id, result: CALL_RESULT })
          return
        default:
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
      }
    })
  })
  nodeServers.push(srv)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
  const { port } = srv.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    executions: () => executions,
    attempts: () => calls,
    initializes: () => initializes,
    resumes: () => 0,
    log,
  }
}

type LooseCall = (
  args: Record<string, unknown>,
  context: ToolUseContext,
  canUseTool: unknown,
  parentMessage: unknown,
) => Promise<{ data: unknown }>

// The model's tool_use block: its id travels as `_meta['claudecode/toolUseId']`,
// which is what the client keys a call's POST outcome by (a call without one is
// never retried), so every call here carries one.
let toolUseSeq = 0
function toolUseMessage() {
  return { message: { content: [{ type: 'tool_use', id: `toolu_interrupted_${++toolUseSeq}`, name: 'charge', input: {} }] } }
}

function makeContext(): ToolUseContext {
  return { abortController: new AbortController(), setAppState: () => {} } as unknown as ToolUseContext
}

function httpServerConfig(url: string, extra: Record<string, unknown> = {}): ScopedMcpServerConfig {
  return { type: 'http', url, scope: 'user', protocol: 'legacy', ...extra } as ScopedMcpServerConfig
}

/** Connects for real (connectToServer) and runs the MCP tool's own `call` — the path with the session retry. */
async function callChargeThroughTool(name: string, config: ScopedMcpServerConfig) {
  usedNames.push({ name, config })
  const connection: MCPServerConnection = await connectToServer(name, config)
  if (connection.type !== 'connected') throw new Error(`fixture did not connect: ${connection.type}`)
  const [tool] = await fetchToolsForClient(connection)
  const call = (tool as Tool).call.bind(tool) as unknown as LooseCall
  const started = Date.now()
  const outcome = await call({}, makeContext(), undefined, toolUseMessage()).then(
    r => ({ settled: 'resolved' as const, value: r.data as unknown, error: undefined as string | undefined }),
    (e: unknown) => ({ settled: 'rejected' as const, value: undefined as unknown, error: (e as Error).message }),
  )
  return { ...outcome, elapsedMs: Date.now() - started }
}

// --- M1 / NEW-1 ---------------------------------------------------------------------

describe('M1 — a call that may have run is not sent again', () => {
  test('M1: a call whose stream dropped after the server ran it is not run a second time', async () => {
    const server = startCountingServer('run-then-drop')
    const outcome = await callChargeThroughTool('m1-run-then-drop', httpServerConfig(server.url))
    // Before 2026-12-12 the transport resumed, got 404, the connection closed,
    // and callTool called that a session expiry, so the call was resent on a new
    // session.
    expect({ executions: server.executions(), settled: outcome.settled }).toEqual({ executions: 1, settled: 'rejected' })
    // NEW-1: onclose already dropped the cache entry, so clearing it must not
    // open a throwaway session — and the call is not retried, so no second one.
    expect(server.initializes()).toBe(1)
  }, 15_000)

  test('M1 (network error): a POST that failed before any HTTP answer is not sent again', async () => {
    const server = await startSocketDropServer()
    const outcome = await callChargeThroughTool('m1-socket-drop', httpServerConfig(server.url))
    // The server may have received the request, so the client must not repeat it.
    expect({ attempts: server.attempts(), settled: outcome.settled }).toEqual({ attempts: 1, settled: 'rejected' })
  }, 15_000)

  test('control: a call whose own POST was answered 404/-32001 (never ran) is retried once and runs once', async () => {
    const server = startCountingServer('expired-before-run')
    const outcome = await callChargeThroughTool('m1-expired-before-run', httpServerConfig(server.url))
    expect(outcome.settled).toBe('resolved')
    expect(outcome.value).toEqual([{ type: 'text', text: 'charged' }])
    expect({ attempts: server.attempts(), executions: server.executions() }).toEqual({ attempts: 2, executions: 1 })
  }, 15_000)

  test('NEW-1: recovering from an expiry opens one new session, not a throwaway one first', async () => {
    const server = startCountingServer('expired-before-run')
    await callChargeThroughTool('new1-one-session', httpServerConfig(server.url))
    // s1 = the original session, s2 = the retry's. Before 2026-12-12
    // clearServerCache found the cache already emptied by onclose, connected s2
    // only to clean it up (DELETE s2), and the retry ran on s3.
    expect(server.initializes()).toBe(2)
  }, 15_000)
})

// --- M3 ------------------------------------------------------------------------------

describe('M3 — a reply stream that ends with no reply', () => {
  const TOOL_TIMEOUT_MS = 1500

  test('M3: a call whose SSE reply stream ends with no reply fails at once, not at toolTimeout', async () => {
    const server = startCountingServer('lost-reply')
    const outcome = await callChargeThroughTool(
      'm3-lost-reply',
      httpServerConfig(server.url, { toolTimeout: TOOL_TIMEOUT_MS }),
    )
    expect(outcome.settled).toBe('rejected')
    // It rejects as soon as the stream ends (a few ms); before 2026-12-12 it
    // waited for toolTimeout.
    expect(outcome.elapsedMs).toBeLessThan(500)
  }, 15_000)

  test('M3: the lost reply reaches the caller as McpRequestInterruptedError, saying the tool may have run', async () => {
    const server = startCountingServer('lost-reply')
    const name = 'm3-lost-reply-error'
    const config = httpServerConfig(server.url, { toolTimeout: TOOL_TIMEOUT_MS })
    usedNames.push({ name, config })
    const connection = await connectToServer(name, config)
    if (connection.type !== 'connected') throw new Error(`fixture did not connect: ${connection.type}`)
    const [tool] = await fetchToolsForClient(connection)
    const call = (tool as Tool).call.bind(tool) as unknown as LooseCall
    const error = await call({}, makeContext(), undefined, toolUseMessage()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(McpRequestInterruptedError)
    expect((error as Error).message).toBe(
      `MCP tool "charge" on "${name}" was interrupted when its reply stream ended with no reply. It may already have run, and Claudin did not repeat it. Check before calling it again.`,
    )
    expect(server.executions()).toBe(1)
  }, 15_000)

  test('control: the same server answering on the SSE stream resolves at once', async () => {
    const server = startCountingServer('sse-reply')
    const outcome = await callChargeThroughTool('m3-sse-reply', httpServerConfig(server.url, { toolTimeout: TOOL_TIMEOUT_MS }))
    expect(outcome.settled).toBe('resolved')
    expect(outcome.value).toEqual([{ type: 'text', text: 'charged' }])
    expect(outcome.elapsedMs).toBeLessThan(500)
    expect(server.executions()).toBe(1)
  }, 15_000)
})
