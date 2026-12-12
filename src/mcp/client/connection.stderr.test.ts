/**
 * A7 (opencode tools+MCP round, 2026-12-12): a stdio server's stderr is logged
 * only while connecting. What it writes after connect — and the last words of
 * a server that crashes — never reach the log. RED tests assert the fix (each
 * chunk goes to the MCP debug log, and the tail is logged on close); the
 * control pins the startup stderr.
 *
 * The fixture is a newline-delimited JSON-RPC stdio server written to a temp
 * dir, driven by env:
 *   FIXTURE_STARTUP_STDERR  written to stderr at spawn, before initialize
 *   FIXTURE_LATE_STDERR     written to stderr 50 ms after notifications/initialized
 *   FIXTURE_CRASH=1         exits with code 1 20 ms after the late stderr
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { connectToServer, getServerCacheKey } from 'src/mcp/client/connection.js'
import { setEraCacheDirForTests } from 'src/mcp/client/eraCache.js'
import type { ConnectedMCPServer, MCPServerConnection, ScopedMcpServerConfig } from 'src/mcp/types.js'
import * as log from 'src/shared/log.js'

const STDERR_SERVER_SOURCE = `
if (process.env.FIXTURE_STARTUP_STDERR) process.stderr.write(process.env.FIXTURE_STARTUP_STDERR)
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'stderr-fixture', version: '1.0.0' },
        },
      }) + '\\n')
    } else if (msg.method === 'notifications/initialized') {
      setTimeout(() => {
        if (process.env.FIXTURE_LATE_STDERR) process.stderr.write(process.env.FIXTURE_LATE_STDERR)
        if (process.env.FIXTURE_CRASH === '1') setTimeout(() => process.exit(1), 20)
      }, 50)
    } else if (msg.id !== undefined && msg.method) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not found' },
      }) + '\\n')
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`

const macroHost = globalThis as Record<string, unknown>
let savedMacro: unknown
let fixtureDir = ''
let script = ''
const connections: MCPServerConnection[] = []
let logged: { errors: ReturnType<typeof spyOn>; debugs: ReturnType<typeof spyOn> }

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'mcp-stderr-'))
  script = join(fixtureDir, 'server.js')
  writeFileSync(script, STDERR_SERVER_SOURCE)
})

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true })
})

beforeEach(() => {
  savedMacro = macroHost.MACRO
  macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
  setEraCacheDirForTests(fixtureDir)
  logged = { errors: spyOn(log, 'logMCPError'), debugs: spyOn(log, 'logMCPDebug') }
})

afterEach(async () => {
  for (const connection of connections.splice(0)) {
    if (connection.type === 'connected') await connection.cleanup().catch(() => {})
    connectToServer.cache.delete(getServerCacheKey(connection.name, connection.config))
  }
  logged.errors.mockRestore()
  logged.debugs.mockRestore()
  setEraCacheDirForTests(undefined)
  if (savedMacro === undefined) delete macroHost.MACRO
  else macroHost.MACRO = savedMacro
})

function stdioConfig(env: Record<string, string>): ScopedMcpServerConfig {
  return {
    type: 'stdio',
    command: process.execPath,
    args: [script],
    env,
    scope: 'user',
    protocol: 'legacy',
  } as ScopedMcpServerConfig
}

async function connect(name: string, config: ScopedMcpServerConfig): Promise<MCPServerConnection> {
  const connection = await connectToServer(name, config)
  connections.push(connection)
  return connection
}

function loggedText(): string[] {
  return [...logged.errors.mock.calls, ...logged.debugs.mock.calls].map(call => call.map(String).join(' '))
}

describe('A7 — a stdio server’s stderr after connect', () => {
  test('control: stderr written before connect completes is logged', async () => {
    const marker = `startup-${crypto.randomUUID()}`
    const connection = await connect('a7-startup', stdioConfig({ FIXTURE_STARTUP_STDERR: marker }))
    expect(connection.type).toBe('connected')
    expect(loggedText().some(line => line.includes(marker))).toBe(true)
  }, 15_000)

  test('A7 RED: stderr a running server writes after connect reaches the log', async () => {
    const marker = `late-${crypto.randomUUID()}`
    const connection = await connect('a7-late', stdioConfig({ FIXTURE_LATE_STDERR: marker }))
    expect(connection.type).toBe('connected')
    // Our own listener proves the bytes reached the client's stderr pipe.
    let piped = ''
    const stderr = ((connection as ConnectedMCPServer).client.transport as { stderr?: NodeJS.ReadableStream }).stderr
    if (!stderr) throw new Error('fixture: the stdio transport has no stderr pipe')
    stderr.on('data', (chunk: Buffer) => {
      piped += chunk.toString()
    })
    await Bun.sleep(500)
    expect({ reachedPipe: piped.includes(marker), logged: loggedText().some(line => line.includes(marker)) }).toEqual({
      reachedPipe: true,
      logged: true,
    })
  }, 15_000)

  test('A7 RED: the stderr of a server that crashes after connect reaches the log', async () => {
    const marker = `fatal-${crypto.randomUUID()}`
    const connection = await connect('a7-crash', stdioConfig({ FIXTURE_LATE_STDERR: marker, FIXTURE_CRASH: '1' }))
    expect(connection.type).toBe('connected')
    await Bun.sleep(500)
    const closed = loggedText().some(line => line.includes('connection closed'))
    expect({ closed, stderrLogged: loggedText().some(line => line.includes(marker)) }).toEqual({
      closed: true,
      stderrLogged: true,
    })
    // The tail is logged again beside the close, not only chunk by chunk.
    expect(loggedText().some(line => line.includes('before the connection closed') && line.includes(marker))).toBe(true)
  }, 15_000)
})
