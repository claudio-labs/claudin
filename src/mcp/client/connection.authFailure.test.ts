/**
 * A1 (opencode tools+MCP round, 2026-12-12): a connect-time 401 that the SDK
 * raises AFTER it refreshed the token (SdkHttpError ClientHttpAuthentication)
 * lands `failed`, so the user is never offered a login; an UnauthorizedError
 * lands `needs-auth`. RED tests assert the fix (both are `needs-auth`); the
 * controls pin the UnauthorizedError path.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client'

import { failingTransport, stubCreateTransport } from 'src/mcp/__testutils__/connectionHarness.js'
import {
  installMemoryStorage,
  type ProtectedResource,
  startProtectedResource,
} from 'src/mcp/__testutils__/protectedResourceServer.js'
import { getServerKey } from 'src/mcp/auth/serverKey.js'
import { clearMcpAuthCache } from 'src/mcp/client/authCache.js'
import { connectToServer, getServerCacheKey } from 'src/mcp/client/connection.js'
import { setEraCacheDirForTests } from 'src/mcp/client/eraCache.js'
import type { McpHTTPServerConfig, MCPServerConnection, ScopedMcpServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'

const macroHost = globalThis as Record<string, unknown>
let savedMacro: unknown
let savedConfigDir: string | undefined
let dir = ''
const resources: ProtectedResource[] = []
const connections: MCPServerConnection[] = []
const spies: { mockRestore: () => void }[] = []

beforeEach(() => {
  savedMacro = macroHost.MACRO
  macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
  dir = mkdtempSync(join(tmpdir(), 'mcp-a1-'))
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
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const resource of resources.splice(0)) resource.stop()
  clearMcpAuthCache()
  _setSecureStorageForTesting(null)
  setEraCacheDirForTests(undefined)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(dir, { recursive: true, force: true })
  if (savedMacro === undefined) delete macroHost.MACRO
  else macroHost.MACRO = savedMacro
})

async function connect(name: string, config: ScopedMcpServerConfig): Promise<MCPServerConnection> {
  const connection = await connectToServer(name, config)
  connections.push(connection)
  return connection
}

function protectedResource(): ProtectedResource {
  const resource = startProtectedResource()
  resources.push(resource)
  return resource
}

function seedToken(name: string, config: ScopedMcpServerConfig, mcpUrl: string, fields: Record<string, unknown>) {
  installMemoryStorage({
    mcpOAuth: {
      [getServerKey(name, config as McpHTTPServerConfig)]: {
        serverName: name,
        serverUrl: mcpUrl,
        clientId: 'cid',
        ...fields,
      } as NonNullable<SecureStorageData['mcpOAuth']>[string],
    },
  })
}

describe('A1 — a connect-time 401 after the SDK refreshed', () => {
  test('A1 RED (seam): SdkHttpError(ClientHttpAuthentication) from connect lands needs-auth', async () => {
    const error = new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Server returned 401 after re-authentication', {
      status: 401,
      statusText: 'Unauthorized',
    })
    spies.push(stubCreateTransport(() => ({ transport: failingTransport(error) })))
    const connection = await connect('a1-seam', { type: 'http', url: 'http://127.0.0.1:1/mcp', scope: 'user' })
    expect(connection.type).toBe('needs-auth')
  })

  test('A1 RED (real server): stored tokens, the SDK refreshes them, the server still 401s → needs-auth', async () => {
    const resource = protectedResource()
    const name = 'a1-refreshed-401'
    const config = { type: 'http', url: resource.mcpUrl, scope: 'user' } as ScopedMcpServerConfig
    seedToken(name, config, resource.mcpUrl, {
      accessToken: 'stale-access',
      refreshToken: 'stored-refresh',
      expiresAt: Date.now() + 3_600_000,
    })
    spies.push(spyOn(console, 'warn').mockImplementation(() => {}))
    const connection = await connect(name, config)
    expect({ type: connection.type, sdkRefreshed: resource.tokenBodies.length > 0 }).toEqual({
      type: 'needs-auth',
      sdkRefreshed: true,
    })
  }, 15_000)

  test('control: an UnauthorizedError (no token to refresh) is needs-auth', async () => {
    const resource = protectedResource()
    const name = 'a1-no-token'
    const config = { type: 'http', url: resource.mcpUrl, scope: 'user' } as ScopedMcpServerConfig
    seedToken(name, config, resource.mcpUrl, { accessToken: '', expiresAt: 0 })
    spies.push(spyOn(console, 'warn').mockImplementation(() => {}))
    const connection = await connect(name, config)
    expect(connection.type).toBe('needs-auth')
  }, 15_000)

  test('control (seam): UnauthorizedError from connect lands needs-auth', async () => {
    spies.push(stubCreateTransport(() => ({ transport: failingTransport(new UnauthorizedError('no token')) })))
    const connection = await connect('a1-seam-unauthorized', { type: 'http', url: 'http://127.0.0.1:1/mcp', scope: 'user' })
    expect(connection.type).toBe('needs-auth')
  })
})
