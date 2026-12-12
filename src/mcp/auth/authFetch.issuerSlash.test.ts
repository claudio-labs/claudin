/**
 * A6 (opencode tools+MCP round, 2026-12-12; opencode 0081ffabb4, JumpCloud):
 * an authorization server whose issuer differs from its discovery URL only by
 * a trailing slash fails metadata validation (IssuerMismatchError), so both
 * Claudin's own metadata fetch and the SDK login lose it. RED tests assert the
 * fix; the control serves an exactly matching issuer.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Server } from 'bun'
import { auth } from '@modelcontextprotocol/client'

import { authServerMetadata, installMemoryStorage } from 'src/mcp/__testutils__/protectedResourceServer.js'
import { fetchAuthServerMetadata } from 'src/mcp/auth/authFetch.js'
import { ClaudeAuthProvider } from 'src/mcp/auth/claudeAuthProvider.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'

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
  test("A6 RED (fetchAuthServerMetadata, root MCP URL): the metadata is kept", async () => {
    const fx = startSlashMismatch(true)
    const metadata = await fetchAuthServerMetadata('a6-metadata', fx.mcpUrl, undefined)
    expect(metadata?.issuer).toBe(`${fx.asBase}/`)
  })

  test("A6 RED (the login's first sdkAuth call): discovery succeeds and the login redirects", async () => {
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
