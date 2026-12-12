/**
 * A local OAuth-protected MCP resource for auth tests: one Bun server that is
 * the resource (`/mcp`, every POST answered 401 with a resource_metadata
 * challenge), its protected-resource metadata, and its authorization server,
 * whose token endpoint records every request body and answers `tokenAnswer`.
 *
 * Plus an in-memory secure storage the test can seed and read back. The caller
 * stops the server (`stop`) and calls `_setSecureStorageForTesting(null)` in
 * its teardown.
 */
import type { Server } from 'bun'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'

export type ProtectedResource = {
  base: string
  mcpUrl: string
  /** Body of every token-endpoint request, in order. */
  tokenBodies: URLSearchParams[]
  mcpPosts: () => number
  stop: () => void
}

/** Authorization-server metadata for `base`; `issuer` defaults to `base`. */
export function authServerMetadata(base: string, issuer = base) {
  return {
    issuer,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
  }
}

const freshTokens = (n: number) =>
  Response.json({ access_token: `fresh-${n}`, refresh_token: 'fresh-refresh', token_type: 'Bearer', expires_in: 3600 })

export function startProtectedResource(
  tokenAnswer: (n: number) => Response = freshTokens,
): ProtectedResource {
  const tokenBodies: URLSearchParams[] = []
  let mcpPosts = 0
  const srv: Server<unknown> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(req): Promise<Response> {
      const base: string = `http://127.0.0.1:${srv.port}`
      const url = new URL(req.url)
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] })
      }
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        return Response.json(authServerMetadata(base))
      }
      if (url.pathname === '/token') {
        tokenBodies.push(new URLSearchParams(await req.text()))
        return tokenAnswer(tokenBodies.length)
      }
      if (url.pathname === '/register') {
        return Response.json({ ...((await req.json()) as object), client_id: 'registered' }, { status: 201 })
      }
      if (url.pathname === '/mcp' && req.method === 'POST') {
        mcpPosts++
        return new Response('unauthorized', {
          status: 401,
          headers: { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` },
        })
      }
      return new Response('not found', { status: 404 })
    },
  })
  const base = `http://127.0.0.1:${srv.port}`
  return { base, mcpUrl: `${base}/mcp`, tokenBodies, mcpPosts: () => mcpPosts, stop: () => srv.stop(true) }
}

/** Installs an in-memory secure storage seeded with `initial`; `data()` reads what was last written. */
export function installMemoryStorage(initial: SecureStorageData = {}): { data: () => SecureStorageData } {
  let data = structuredClone(initial)
  _setSecureStorageForTesting({
    name: 'memory',
    read: () => structuredClone(data),
    readAsync: async () => structuredClone(data),
    update: next => {
      data = structuredClone(next)
      return { success: true }
    },
    delete: () => true,
  })
  return { data: () => data }
}
