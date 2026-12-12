/**
 * A9 (opencode tools+MCP round, 2026-12-12): a 2026-07-28 server that answers
 * `subscriptions/listen` with a JSON-RPC error (e.g. -32601) is not asked
 * again: a protocol refusal is logged, not reopened. Before 2026-12-12 it was
 * asked again after every backoff, forever. The control keeps the backoff for a
 * listen that failed locally with no answer.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type McpSubscription,
  ProtocolError,
  ProtocolErrorCode,
  type SubscriptionFilter,
} from '@modelcontextprotocol/client'

import { type ModernFixture, serveModern } from 'src/mcp/__testutils__/eraServers.js'
import { connectToServer, getServerCacheKey } from 'src/mcp/client/connection.js'
import { setEraCacheDirForTests } from 'src/mcp/client/eraCache.js'
import {
  type ListenClient,
  startMcpSubscriptions,
  stopMcpSubscriptions,
  type SubscriptionTimings,
} from 'src/mcp/client/subscriptions.js'
import type { ConnectedMCPServer, MCPServerConnection, ScopedMcpServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import * as log from 'src/shared/log.js'

const FAST: SubscriptionTimings = { baseDelayMs: 10, maxDelayMs: 40, stableMs: 10_000 }

function fakeListenClient() {
  const listens: Array<{ resolve: (s: McpSubscription) => void; reject: (e: Error) => void }> = []
  const client = {
    getProtocolEra: () => 'modern',
    getServerCapabilities: () => ({ tools: { listChanged: true } }),
    listen: (_filter: SubscriptionFilter) =>
      new Promise<McpSubscription>((resolve, reject) => listens.push({ resolve, reject })),
    transport: {},
  } as unknown as ListenClient
  return { client, listens }
}

describe('A9 — a subscriptions/listen the server refuses (hand-settled client)', () => {
  test('A9: a JSON-RPC refusal (-32601) is not listened again', async () => {
    const fake = fakeListenClient()
    startMcpSubscriptions('a9-refused', fake.client, { timings: FAST })
    fake.listens[0]!.reject(new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found'))
    await Bun.sleep(200)
    const listens = fake.listens.length
    await stopMcpSubscriptions(fake.client)
    expect(listens).toBe(1)
  })

  test('control: a listen that failed locally (no answer) is tried again', async () => {
    const fake = fakeListenClient()
    startMcpSubscriptions('a9-local-failure', fake.client, { timings: FAST })
    fake.listens[0]!.reject(new Error('ack timed out'))
    await Bun.sleep(100)
    const listens = fake.listens.length
    await stopMcpSubscriptions(fake.client)
    expect(listens).toBeGreaterThan(1)
  })
})

describe('A9 — a real 2026-07-28 server that answers listen with -32601', () => {
  const macroHost = globalThis as Record<string, unknown>
  let savedMacro: unknown
  let dir = ''
  let fixture: ModernFixture | undefined
  let connection: MCPServerConnection | undefined
  let errors: ReturnType<typeof spyOn> | undefined

  afterEach(async () => {
    if (connection?.type === 'connected') {
      await stopMcpSubscriptions(connection.client).catch(() => {})
      await connection.cleanup().catch(() => {})
    }
    if (connection) connectToServer.cache.delete(getServerCacheKey(connection.name, connection.config))
    connection = undefined
    await fixture?.stop()
    fixture = undefined
    errors?.mockRestore()
    errors = undefined
    _setSecureStorageForTesting(null)
    setEraCacheDirForTests(undefined)
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
    if (savedMacro === undefined) delete macroHost.MACRO
    else macroHost.MACRO = savedMacro
  })

  test('A9: one listen, not a retry loop', async () => {
    savedMacro = macroHost.MACRO
    macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
    dir = mkdtempSync(join(tmpdir(), 'mcp-a9-'))
    setEraCacheDirForTests(dir)
    _setSecureStorageForTesting({
      name: 'memory',
      read: () => ({}),
      readAsync: async () => ({}),
      update: () => ({ success: true }),
      delete: () => true,
    })
    fixture = serveModern(
      server => {
        server.registerTool('ping', { description: 'pong' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }))
      },
      {
        answer: body =>
          body?.method === 'subscriptions/listen'
            ? Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } })
            : undefined,
      },
    )
    errors = spyOn(log, 'logMCPError')
    connection = await connectToServer('a9-real', { type: 'http', url: fixture.url, scope: 'user' } as ScopedMcpServerConfig)
    expect(connection.type).toBe('connected')
    const connected = connection as ConnectedMCPServer
    startMcpSubscriptions(connected.name, connected.client, { timings: FAST })
    await Bun.sleep(400)
    await stopMcpSubscriptions(connected.client)
    const listens = fixture.methods().filter(m => m === 'POST subscriptions/listen').length
    expect(listens).toBe(1)
  }, 15_000)
})
