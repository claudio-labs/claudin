/**
 * A2 / A2b (opencode tools+MCP round, 2026-12-12): after a stateful Streamable
 * HTTP server restarts, what it answers the old session decides whether the
 * client heals. A 404/-32001, a 400 "Server not initialized" (a restarted 1.x
 * SDK server) and a 400 "No valid session ID provided" (routers copied from the
 * older SDK example) are all classified as a session expiry
 * (McpSessionExpiredError). Before 2026-12-12 only the 404 was, and after
 * either 400 the connection never healed. The control pins the 404.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Server } from 'bun'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'

import { installMemoryStorage } from 'src/mcp/__testutils__/protectedResourceServer.js'
import { clearMcpAuthCache } from 'src/mcp/client/authCache.js'
import { callMCPTool } from 'src/mcp/client/callTool.js'
import { connectToServer, getServerCacheKey } from 'src/mcp/client/connection.js'
import { setEraCacheDirForTests } from 'src/mcp/client/eraCache.js'
import type { MCPServerConnection, ScopedMcpServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'

const macroHost = globalThis as Record<string, unknown>
let savedMacro: unknown
let savedConfigDir: string | undefined
let dir = ''
const servers: Server<unknown>[] = []
const connections: MCPServerConnection[] = []

beforeEach(() => {
  savedMacro = macroHost.MACRO
  macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
  dir = mkdtempSync(join(tmpdir(), 'mcp-a2-'))
  savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = dir
  setEraCacheDirForTests(dir)
  installMemoryStorage()
})

afterEach(async () => {
  for (const connection of connections.splice(0)) {
    if (connection.type === 'connected') await connection.cleanup().catch(() => {})
    connectToServer.cache.delete(getServerCacheKey(connection.name, connection.config))
  }
  for (const srv of servers.splice(0)) srv.stop(true)
  clearMcpAuthCache()
  _setSecureStorageForTesting(null)
  setEraCacheDirForTests(undefined)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(dir, { recursive: true, force: true })
  if (savedMacro === undefined) delete macroHost.MACRO
  else macroHost.MACRO = savedMacro
})

/**
 * A stateful 2025 server on the 1.x SDK (one transport per session, as
 * eraServers.serveLegacy). `restart()` forgets every session, as a process
 * restart would. What a request with a forgotten session id gets:
 *   'sdk'      a fresh SDK transport handles it → 400 "Server not initialized"
 *   '404'      the current SDK examples' router: 404 / -32001 Session not found
 *   'old-400'  the pre-fix example router: 400 / -32000 No valid session ID provided
 */
function startSessionServer(unknown: 'sdk' | '404' | 'old-400') {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
  const srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const body = req.method === 'POST' ? (JSON.parse(await req.clone().text()) as { method?: string }) : undefined
      const sid = req.headers.get('mcp-session-id')
      const existing = sid ? sessions.get(sid) : undefined
      if (existing) return existing.handleRequest(req, { parsedBody: body })
      if (body?.method !== 'initialize' && req.method === 'POST') {
        if (unknown === '404' && sid) {
          return Response.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }, { status: 404 })
        }
        if (unknown === 'old-400') {
          return Response.json(
            { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: No valid session ID provided' }, id: null },
            { status: 400 },
          )
        }
      }
      const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: id => {
          sessions.set(id, transport)
        },
      })
      const server = new LegacyMcpServer({ name: 'session-fixture', version: '1.32.2' })
      server.registerTool('hello', { description: 'says hi' }, async () => ({ content: [{ type: 'text', text: 'hi' }] }))
      await server.connect(transport)
      return transport.handleRequest(req, { parsedBody: body })
    },
  })
  servers.push(srv)
  return { url: `http://127.0.0.1:${srv.port}/mcp`, restart: () => sessions.clear() }
}

async function callAfterRestart(name: string, unknown: 'sdk' | '404' | 'old-400') {
  const server = startSessionServer(unknown)
  const config = { type: 'http', url: server.url, scope: 'user', protocol: 'legacy' } as ScopedMcpServerConfig
  const connection = await connectToServer(name, config)
  connections.push(connection)
  if (connection.type !== 'connected') throw new Error(`fixture did not connect: ${connection.type}`)
  const call = () =>
    callMCPTool({ client: connection, tool: 'hello', args: {}, signal: new AbortController().signal }).then(
      result => ({ result, error: undefined }),
      (e: unknown) => ({ result: undefined, error: e as Error }),
    )
  const before = await call()
  if (before.error) throw before.error
  expect(before.result?.content).toEqual([{ type: 'text', text: 'hi' }])
  server.restart()
  return (await call()).error
}

describe('A2 — session-expiry classification after a server restart', () => {
  test('control: an SDK router answers an unknown session 404/-32001, which is classified as expiry', async () => {
    const error = await callAfterRestart('a2-404', '404')
    expect(error?.name).toBe('McpSessionExpiredError')
  }, 15_000)

  test('A2b: a restarted SDK server answers the old session 400 "Server not initialized" — classified as expiry', async () => {
    const error = await callAfterRestart('a2b-sdk-400', 'sdk')
    expect(error?.name).toBe('McpSessionExpiredError')
  }, 15_000)

  test('A2: 400 "No valid session ID provided" (older SDK example router) is classified as expiry', async () => {
    const error = await callAfterRestart('a2-old-400', 'old-400')
    expect(error?.name).toBe('McpSessionExpiredError')
  }, 15_000)
})
