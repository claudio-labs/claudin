/**
 * The MCP OAuth refresh (opencode tools+MCP round, 2026-12-12):
 *
 * - A3: a proactive refresh the server refuses (invalid_grant) while the access
 *   token still has life keeps that token. Before 2026-12-12 it wiped it,
 *   signing the user out early.
 * - A4: both the proactive refresh and the SDK's 401 refresh (auth()) name the
 *   stored scope; the provider answers `scopeForRefresh`. Before 2026-12-12
 *   neither named it.
 *
 * The controls pin what the refresh already did right. The token endpoint is a
 * local server that records every request body.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auth } from '@modelcontextprotocol/client'

import {
  installMemoryStorage,
  type ProtectedResource,
  startProtectedResource,
} from 'src/mcp/__testutils__/protectedResourceServer.js'
import { ClaudeAuthProvider } from 'src/mcp/auth/claudeAuthProvider.js'
import { getServerKey } from 'src/mcp/auth/serverKey.js'
import { clearMcpAuthCache } from 'src/mcp/client/authCache.js'
import type { McpHTTPServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'

const macroHost = globalThis as Record<string, unknown>
let savedMacro: unknown
let savedConfigDir: string | undefined
let dir = ''
const resources: ProtectedResource[] = []
const spies: { mockRestore: () => void }[] = []

beforeEach(() => {
  savedMacro = macroHost.MACRO
  macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
  dir = mkdtempSync(join(tmpdir(), 'mcp-refresh-'))
  savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = dir
  installMemoryStorage()
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const resource of resources.splice(0)) resource.stop()
  clearMcpAuthCache()
  _setSecureStorageForTesting(null)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(dir, { recursive: true, force: true })
  if (savedMacro === undefined) delete macroHost.MACRO
  else macroHost.MACRO = savedMacro
})

function protectedResource(tokenAnswer?: (n: number) => Response): ProtectedResource {
  const resource = startProtectedResource(tokenAnswer)
  resources.push(resource)
  return resource
}

function storedEntry(name: string, resource: ProtectedResource, fields: Record<string, unknown>) {
  return {
    serverName: name,
    serverUrl: resource.mcpUrl,
    accessToken: 'still-valid',
    refreshToken: 'stored-refresh',
    clientId: 'cid',
    discoveryState: { authorizationServerUrl: resource.base },
    ...fields,
  } as NonNullable<SecureStorageData['mcpOAuth']>[string]
}

const invalidGrant = () => Response.json({ error: 'invalid_grant', error_description: 'revoked' }, { status: 400 })

describe('A3 — a refused proactive refresh', () => {
  test('A3: invalid_grant while the access token has 200 s left keeps the access token', async () => {
    const resource = protectedResource(invalidGrant)
    const name = 'a3-still-valid'
    const config: McpHTTPServerConfig = { type: 'http', url: resource.mcpUrl }
    const key = getServerKey(name, config)
    const store = installMemoryStorage({
      mcpOAuth: { [key]: storedEntry(name, resource, { expiresAt: Date.now() + 200_000 }) },
    })
    const provider = new ClaudeAuthProvider(name, config)
    const first = await provider.tokens()
    const second = await provider.tokens()
    expect({
      refreshTried: resource.tokenBodies.length > 0,
      first: first?.access_token,
      second: second?.access_token,
      stored: store.data().mcpOAuth?.[key]?.accessToken,
    }).toEqual({ refreshTried: true, first: 'still-valid', second: 'still-valid', stored: 'still-valid' })
    // The refused refresh token is not handed out again, already on the call that was refused.
    expect({ first: first?.refresh_token, second: second?.refresh_token }).toEqual({ first: undefined, second: undefined })
  }, 15_000)

  test('control: invalid_grant on an EXPIRED token clears it', async () => {
    const resource = protectedResource(invalidGrant)
    const name = 'a3-expired'
    const config: McpHTTPServerConfig = { type: 'http', url: resource.mcpUrl }
    const key = getServerKey(name, config)
    const store = installMemoryStorage({
      mcpOAuth: { [key]: storedEntry(name, resource, { expiresAt: Date.now() - 1000 }) },
    })
    const provider = new ClaudeAuthProvider(name, config)
    await provider.tokens()
    expect(await provider.tokens()).toBeUndefined()
    expect(store.data().mcpOAuth?.[key]?.refreshToken).toBeUndefined()
  }, 15_000)

  test('control: a token with more than 5 min left is not refreshed at all', async () => {
    const resource = protectedResource(invalidGrant)
    const name = 'a3-fresh'
    const config: McpHTTPServerConfig = { type: 'http', url: resource.mcpUrl }
    installMemoryStorage({
      mcpOAuth: { [getServerKey(name, config)]: storedEntry(name, resource, { expiresAt: Date.now() + 3_600_000 }) },
    })
    expect((await new ClaudeAuthProvider(name, config).tokens())?.access_token).toBe('still-valid')
    expect(resource.tokenBodies).toHaveLength(0)
  })
})

describe('A4 — the scope a refresh names', () => {
  test('A4 (proactive refresh): the stored scope is sent', async () => {
    const resource = protectedResource()
    const name = 'a4-proactive'
    const config: McpHTTPServerConfig = { type: 'http', url: resource.mcpUrl }
    installMemoryStorage({
      mcpOAuth: {
        [getServerKey(name, config)]: storedEntry(name, resource, { expiresAt: Date.now() + 60_000, scope: 'read write' }),
      },
    })
    await new ClaudeAuthProvider(name, config).tokens()
    expect(resource.tokenBodies).toHaveLength(1)
    expect({
      grant: resource.tokenBodies[0]!.get('grant_type'),
      scope: resource.tokenBodies[0]!.get('scope'),
    }).toEqual({ grant: 'refresh_token', scope: 'read write' })
  }, 15_000)

  test("A4 (the SDK's 401 refresh, auth()): the provider answers scopeForRefresh and the scope is sent", async () => {
    const resource = protectedResource()
    const name = 'a4-sdk'
    const config: McpHTTPServerConfig = { type: 'http', url: resource.mcpUrl }
    installMemoryStorage({
      mcpOAuth: {
        [getServerKey(name, config)]: storedEntry(name, resource, {
          expiresAt: Date.now() + 3_600_000,
          scope: 'read write',
        }),
      },
    })
    spies.push(spyOn(console, 'warn').mockImplementation(() => {}))
    const provider = new ClaudeAuthProvider(name, config)
    expect(await auth(provider, { serverUrl: resource.mcpUrl })).toBe('AUTHORIZED')
    expect(resource.tokenBodies).toHaveLength(1)
    expect({
      hasScopeForRefresh: typeof (provider as { scopeForRefresh?: unknown }).scopeForRefresh,
      scope: resource.tokenBodies[0]!.get('scope'),
    }).toEqual({ hasScopeForRefresh: 'function', scope: 'read write' })
  }, 15_000)
})
