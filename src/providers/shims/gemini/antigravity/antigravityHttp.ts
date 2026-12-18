/**
 * The HTTP client every Antigravity request goes out on, so the wire is the
 * one the official `agy` CLI (Go net/http) sends. Captured with agy 1.5.20 on
 * 2026-11-29, every `v1internal:*` call is HTTP/1.1 with exactly:
 *
 *   Host / User-Agent / Content-Length / Authorization / Content-Type /
 *   Accept-Encoding: gzip
 *
 * agy 1.6.0 (re-captured 2026-12-17) gzips a body of 1 KB or more, under the
 * account flag `gzip-request-min-bytes`, and Content-Encoding: gzip lands
 * between Authorization and Content-Type. Only the model call is that big.
 *
 * `fetch` (undici) cannot write that block: it puts a lowercase `host` and
 * `connection` first, appends `accept`, `accept-language` and
 * `sec-fetch-mode`, and moves `content-length` to the end. `node:https` with
 * the headers set in this order and `Connection` removed writes it byte for
 * byte and still reuses the socket.
 *
 * TLS is as close to Go's ClientHello as OpenSSL allows: Go's 13 cipher
 * suites, ALPN `http/1.1`, an OCSP status request, no session ticket and no
 * encrypt-then-MAC. OpenSSL still sends psk_key_exchange_modes, sends neither
 * SCT nor signature_algorithms_cert, and lists the TLS 1.3 suites first.
 * Behind HTTPS_PROXY the target TLS is the proxy agent's, without these.
 *
 * A socket silent for the shim's idle timeout (API_TIMEOUT_MS, else 600 s)
 * fails the request, as the fetch path does; Esc still aborts it at any time.
 */
import { constants } from 'node:crypto'
import type { Agent as HttpAgent, ClientRequest, IncomingMessage, RequestOptions } from 'node:http'
import { Agent, request as httpsRequest } from 'node:https'
import { pipeline, Readable } from 'node:stream'
import { createGunzip, gzipSync } from 'node:zlib'
import { resolveShimIdleTimeoutMs } from 'src/providers/shims/openaiShim/fetchTimeout.js'
import { getProxyUrl, getWebSocketProxyAgent, shouldBypassProxy } from 'src/providers/transport/proxy.js'

const GZIP_RE = /\bgzip\b/i
/** agy's `gzip-request-min-bytes`, 1024 in the 2026-12-17 capture. */
const GZIP_REQUEST_MIN_BYTES = 1024
/** The OS byte Go's compress/gzip writes (255, unknown); zlib writes 3. */
const GO_GZIP_OS = 0xff

// Go 1.2x's default client suites, in its order (cipher ids from the capture:
// c02b c02f c02c c030 cca9 cca8 c009 c013 c00a c014 1301 1302 1303).
const GO_CIPHERS = [
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-ECDSA-AES128-SHA',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-ECDSA-AES256-SHA',
  'ECDHE-RSA-AES256-SHA',
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
].join(':')

export const GO_TLS_OPTIONS = {
  ALPNProtocols: ['http/1.1'],
  ciphers: GO_CIPHERS,
  requestOCSP: true,
  secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_ENCRYPT_THEN_MAC,
} as const

export type AntigravityHttpRequest = {
  method: 'GET' | 'POST'
  url: string
  userAgent: string
  /** The whole header value, `Bearer <token>`. */
  authorization?: string
  body?: string
  /** Sent only with a body; application/json unless given. */
  contentType?: string
  signal?: AbortSignal
}

type RequestFn = (options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest

export type AntigravityHttpDeps = {
  request: RequestFn
  agentFor: (url: string) => Agent | HttpAgent
}

type WireBody = { data: string | Buffer; length: number; gzip: boolean }

/** The body as agy writes it: as is under 1 KB, gzipped with Go's header bytes from there on. */
function wireBody(body: string): WireBody {
  const length = Buffer.byteLength(body)
  if (length < GZIP_REQUEST_MIN_BYTES) return { data: body, length, gzip: false }
  const data = gzipSync(body)
  data[9] = GO_GZIP_OS
  return { data, length: data.length, gzip: true }
}

/**
 * The header block in Go net/http's order: Host and User-Agent first, then
 * Content-Length, then the request's own headers sorted by name, then the
 * transport's Accept-Encoding.
 */
export function goHeaderBlock(
  req: AntigravityHttpRequest,
  body: WireBody | undefined = req.body === undefined ? undefined : wireBody(req.body),
): Array<[string, string]> {
  const headers: Array<[string, string]> = [
    ['Host', new URL(req.url).host],
    ['User-Agent', req.userAgent],
  ]
  if (body) headers.push(['Content-Length', String(body.length)])
  if (req.authorization) headers.push(['Authorization', req.authorization])
  if (body?.gzip) headers.push(['Content-Encoding', 'gzip'])
  if (body) headers.push(['Content-Type', req.contentType ?? 'application/json'])
  headers.push(['Accept-Encoding', 'gzip'])
  return headers
}

let directAgent: Agent | undefined
const proxyAgents = new Map<string, HttpAgent>()

/** The agent a request to `url` goes out on: the proxy's under HTTPS_PROXY (NO_PROXY honored), else the Go-TLS one. */
export function defaultAgentFor(url: string): Agent | HttpAgent {
  const proxyUrl = getProxyUrl()
  if (proxyUrl && !shouldBypassProxy(url)) {
    let agent = proxyAgents.get(proxyUrl)
    if (!agent) {
      agent = getWebSocketProxyAgent(url)
      if (agent) proxyAgents.set(proxyUrl, agent)
    }
    if (agent) return agent
  }
  directAgent ??= new Agent({ keepAlive: true, ...GO_TLS_OPTIONS })
  return directAgent
}

const defaultDeps: AntigravityHttpDeps = { request: httpsRequest, agentFor: defaultAgentFor }

function toResponse(res: IncomingMessage): Response {
  const gzip = GZIP_RE.test(String(res.headers['content-encoding'] ?? ''))
  const headers = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue
    // The body handed on is decoded, so its encoding and length no longer apply.
    if (gzip && (name === 'content-encoding' || name === 'content-length')) continue
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one)
  }
  const status = res.statusCode ?? 502
  const bodyless = status === 204 || status === 304
  // pipeline, not pipe: a socket that dies mid-body must fail the decoded
  // stream too, or the reader waits on it forever.
  const stream = gzip ? pipeline(res, createGunzip(), () => {}) : res
  return new Response(bodyless ? null : (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>), {
    status,
    statusText: res.statusMessage,
    headers,
  })
}

/** A fetch for Antigravity's hosts that writes the agy header block. */
export function antigravityFetch(
  req: AntigravityHttpRequest,
  deps: AntigravityHttpDeps = defaultDeps,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const url = new URL(req.url)
    const body = req.body === undefined ? undefined : wireBody(req.body)
    const out = deps.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: req.method,
        agent: deps.agentFor(req.url),
        setHost: false,
        signal: req.signal,
      },
      res => resolve(toResponse(res)),
    )
    for (const [name, value] of goHeaderBlock(req, body)) out.setHeader(name, value)
    // Go writes no Connection header; HTTP/1.1 keeps the socket open without it.
    out.removeHeader('Connection')
    out.setTimeout(resolveShimIdleTimeoutMs(req.url), () => {
      out.destroy(new Error(`Antigravity request to ${url.host} timed out with no data.`))
    })
    out.on('error', reject)
    out.end(body?.data)
  })
}
