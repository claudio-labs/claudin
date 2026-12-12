/**
 * A6 (opencode tools+MCP round, 2026-12-12; opencode 0081ffabb4, JumpCloud):
 * an authorization server whose issuer differs from its discovery URL only by
 * a trailing slash is accepted by Claudin's own metadata fetch and by the SDK
 * login. Before 2026-12-12 it failed metadata validation (IssuerMismatchError),
 * so both lost it. The control serves an exactly matching issuer.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Server } from 'bun'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auth } from '@modelcontextprotocol/client'

import { authServerMetadata, installMemoryStorage } from 'src/mcp/__testutils__/protectedResourceServer.js'
import { fetchAuthServerMetadata } from 'src/mcp/auth/authFetch.js'
import { ClaudeAuthProvider } from 'src/mcp/auth/claudeAuthProvider.js'
import { getServerKey } from 'src/mcp/auth/serverKey.js'
import type { McpHTTPServerConfig } from 'src/mcp/types.js'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'

const servers: Server<unknown>[] = []

beforeEach(() => {
  installMemoryStorage()
})

afterEach(() => {
  for (const srv of servers.splice(0)) srv.stop(true)
  _setSecureStorageForTesting(null)
})

function serve(fetch: (req: Request, base: string) => Response | Promise<Response>): string {
  const srv: Server<unknown> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: (req): Response | Promise<Response> => fetch(req, `http://127.0.0.1:${srv.port}`),
  })
  servers.push(srv)
  return `http://127.0.0.1:${srv.port}`
}

/** An MCP server at a root URL whose metadata names `asBase` (no slash); the AS's issuer may add one. */
function startSlashMismatch(issuerSlash: boolean) {
  const asBase = serve(async (req, base) => {
    const url = new URL(req.url)
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
      return Response.json(authServerMetadata(base, issuerSlash ? `${base}/` : base))
    }
    if (url.pathname === '/register') {
      return Response.json({ ...((await req.json()) as object), client_id: 'registered' }, { status: 201 })
    }
    if (url.pathname === '/token') {
      return Response.json({ access_token: 'refreshed', refresh_token: 'next-refresh', token_type: 'Bearer', expires_in: 3600 })
    }
    return new Response('not found', { status: 404 })
  })
  const mcpBase = serve(req => {
    const url = new URL(req.url)
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return Response.json({ resource: `${url.origin}/`, authorization_servers: [asBase] })
    }
    return new Response('not found', { status: 404 })
  })
  return { asBase, mcpUrl: `${mcpBase}/` }
}

describe('A6 — an issuer with a trailing slash its discovery URL lacks', () => {
  test("A6 (fetchAuthServerMetadata, root MCP URL): the metadata is kept", async () => {
    const fx = startSlashMismatch(true)
    const metadata = await fetchAuthServerMetadata('a6-metadata', fx.mcpUrl, undefined)
    expect(metadata?.issuer).toBe(`${fx.asBase}/`)
  })

  test("A6 (the login's first sdkAuth call): discovery succeeds and the login redirects", async () => {
    const fx = startSlashMismatch(true)
    const provider = new ClaudeAuthProvider('a6-login', { type: 'http', url: fx.mcpUrl })
    const result = await auth(provider, { serverUrl: fx.mcpUrl }).catch((e: Error) => `${e.name}: ${e.message}`)
    expect(result).toBe('REDIRECT')
  })

  test('control: the same servers with an exactly matching issuer work both ways', async () => {
    const fx = startSlashMismatch(false)
    expect((await fetchAuthServerMetadata('a6-exact', fx.mcpUrl, undefined))?.issuer).toBe(fx.asBase)
    const provider = new ClaudeAuthProvider('a6-exact-login', { type: 'http', url: fx.mcpUrl })
    expect(await auth(provider, { serverUrl: fx.mcpUrl })).toBe('REDIRECT')
  })
})

describe('A6 — the same issuer on paths that start from a stored discovery state', () => {
  const macroHost = globalThis as Record<string, unknown>
  let savedMacro: unknown
  let savedConfigDir: string | undefined
  let dir = ''

  beforeEach(() => {
    savedMacro = macroHost.MACRO
    macroHost.MACRO = { ...(savedMacro as Record<string, unknown> | undefined), VERSION: '0.0.0-test' }
    // The refresh takes a lock file in the config dir.
    dir = mkdtempSync(join(tmpdir(), 'mcp-a6-'))
    savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
    process.env.CLAUDIN_CONFIG_DIR = dir
  })

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
    rmSync(dir, { recursive: true, force: true })
    if (savedMacro === undefined) delete macroHost.MACRO
    else macroHost.MACRO = savedMacro
  })

  /** A stored entry that recorded only the authorization server's URL, as saveDiscoveryState does. */
  function storeDiscovered(name: string, config: McpHTTPServerConfig, asBase: string, fields: Record<string, unknown> = {}) {
    installMemoryStorage({
      mcpOAuth: {
        [getServerKey(name, config)]: {
          serverName: name,
          serverUrl: config.url,
          accessToken: '',
          expiresAt: 0,
          discoveryState: { authorizationServerUrl: asBase },
          ...fields,
        } as NonNullable<SecureStorageData['mcpOAuth']>[string],
      },
    })
  }

  test('A6 (refresh): the proactive refresh re-discovers the metadata past the slash and refreshes', async () => {
    const fx = startSlashMismatch(true)
    const name = 'a6-refresh'
    const config: McpHTTPServerConfig = { type: 'http', url: fx.mcpUrl }
    storeDiscovered(name, config, fx.asBase, {
      accessToken: 'about-to-expire',
      refreshToken: 'stored-refresh',
      expiresAt: Date.now() + 60_000,
      clientId: 'cid',
    })
    expect((await new ClaudeAuthProvider(name, config).tokens())?.access_token).toBe('refreshed')
  }, 15_000)

  test("A6 (login, stored state): the provider fills in the metadata past the slash and the login redirects", async () => {
    const fx = startSlashMismatch(true)
    const name = 'a6-stored-login'
    const config: McpHTTPServerConfig = { type: 'http', url: fx.mcpUrl }
    storeDiscovered(name, config, fx.asBase)
    const provider = new ClaudeAuthProvider(name, config)
    const result = await auth(provider, { serverUrl: fx.mcpUrl }).catch((e: Error) => `${e.name}: ${e.message}`)
    expect(result).toBe('REDIRECT')
  }, 15_000)
})
