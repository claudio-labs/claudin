// Unit tests over an injected `request`; the block Node's http client really
// writes is antigravityHttp.node.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http'
import { Agent } from 'node:https'
import { Readable } from 'node:stream'
import { gunzipSync, gzipSync } from 'node:zlib'
import { HttpsProxyAgent } from 'https-proxy-agent'
import headerBlocks from 'src/providers/shims/gemini/antigravity/__fixtures__/header-blocks.json'
import {
  antigravityFetch,
  defaultAgentFor,
  GO_TLS_OPTIONS,
  goHeaderBlock,
  type AntigravityHttpDeps,
  type AntigravityHttpRequest,
} from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import { antigravityUserAgent, GO_HTTP_CLIENT_USER_AGENT } from 'src/providers/shims/gemini/antigravity/identity.js'

const UA = 'antigravity/cli/1.6.0 (aidev_client; os_type=linux; arch=amd64; cl=1046865824; auth_method=consumer)'

describe('goHeaderBlock', () => {
  // Each endpoint agy called, rebuilt from what Claudin knows about the call.
  const requests: Record<string, AntigravityHttpRequest> = {
    'www.googleapis.com/oauth2/v2/userinfo': {
      method: 'GET',
      url: 'https://www.googleapis.com/oauth2/v2/userinfo',
      userAgent: GO_HTTP_CLIENT_USER_AGENT,
      authorization: 'Bearer <token>',
    },
    'aicode.googleapis.com/v1alpha:fetchConfig': {
      method: 'GET',
      url: 'https://aicode.googleapis.com/v1alpha:fetchConfig',
      userAgent: UA,
      authorization: 'Bearer <token>',
    },
  }
  // The model call carries the conversation, well past the 1 KB agy starts gzipping at.
  const bodies: Record<string, string> = { streamGenerateContent: JSON.stringify({ project: 'p', request: { contents: 'x'.repeat(2048) } }) }
  for (const method of ['loadCodeAssist', 'fetchUserInfo', 'fetchAvailableModels', 'retrieveUserQuotaSummary', 'listExperiments', 'streamGenerateContent']) {
    requests[`daily-cloudcode-pa.googleapis.com/v1internal:${method}`] = {
      method: 'POST',
      url: `https://daily-cloudcode-pa.googleapis.com/v1internal:${method}`,
      userAgent: UA,
      authorization: 'Bearer <token>',
      body: bodies[method] ?? '{"project":"p"}',
    }
  }

  test.each(Object.entries(headerBlocks))("%s: agy's names, order and values", (endpoint, captured) => {
    const block = goHeaderBlock(requests[endpoint]!)
    expect(block.map(([name, value]) => [name, name === 'Content-Length' ? '<n>' : value])).toEqual(captured.headers)
  })

  test('a GET without a body has no Content-Length nor Content-Type', () => {
    expect(goHeaderBlock({ method: 'GET', url: 'https://h.example:8443/x', userAgent: 'ua' })).toEqual([
      ['Host', 'h.example:8443'],
      ['User-Agent', 'ua'],
      ['Accept-Encoding', 'gzip'],
    ])
  })

  test("a form body: its byte length and the caller's content type", () => {
    expect(
      goHeaderBlock({ method: 'POST', url: 'https://oauth2.googleapis.com/token', userAgent: 'ua', body: 'a=é', contentType: 'application/x-www-form-urlencoded' }),
    ).toEqual([
      ['Host', 'oauth2.googleapis.com'],
      ['User-Agent', 'ua'],
      ['Content-Length', '4'],
      ['Content-Type', 'application/x-www-form-urlencoded'],
      ['Accept-Encoding', 'gzip'],
    ])
  })

  test('an empty body still counts: Content-Length 0', () => {
    expect(goHeaderBlock({ method: 'POST', url: 'https://h/x', userAgent: 'ua', body: '' })).toContainEqual(['Content-Length', '0'])
  })

  test('a body of 1 KB or more goes gzipped, as agy 1.6.0 sends it: Content-Encoding after Authorization, the compressed length', () => {
    // 512 characters, 1024 bytes: the threshold counts bytes.
    const block = goHeaderBlock({ method: 'POST', url: 'https://h/x', userAgent: 'ua', authorization: 'Bearer t', body: 'é'.repeat(512) })
    expect(block.map(([name]) => name)).toEqual([
      'Host',
      'User-Agent',
      'Content-Length',
      'Authorization',
      'Content-Encoding',
      'Content-Type',
      'Accept-Encoding',
    ])
    expect(new Map(block).get('Content-Encoding')).toBe('gzip')
    expect(Number(new Map(block).get('Content-Length'))).toBeLessThan(1024)
  })

  test('a body one byte under 1 KB goes plain', () => {
    const block = new Map(goHeaderBlock({ method: 'POST', url: 'https://h/x', userAgent: 'ua', body: 'x'.repeat(1023) }))
    expect(block.get('Content-Length')).toBe('1023')
    expect(block.has('Content-Encoding')).toBe(false)
  })
})

type Recorded = {
  options?: RequestOptions
  calls: Array<[string, ...unknown[]]>
  idle?: { ms: number; fire: () => void }
  destroyed?: Error
}

function fakeResponse(init: { status?: number; message?: string; headers?: IncomingMessage['headers']; body?: Buffer | string }): IncomingMessage {
  const res = Readable.from(init.body === undefined ? [] : [Buffer.from(init.body)]) as unknown as IncomingMessage
  Object.assign(res, { statusCode: init.status, statusMessage: init.message ?? '', headers: init.headers ?? {} })
  return res
}

/** A `request` double: records what antigravityFetch does to it, answers with `respond` on end(). */
function fakeRequest(respond: ((out: EventEmitter) => IncomingMessage | undefined) | undefined): { deps: AntigravityHttpDeps; recorded: Recorded } {
  const recorded: Recorded = { calls: [] }
  const agent = new Agent()
  const deps: AntigravityHttpDeps = {
    agentFor: url => {
      recorded.calls.push(['agentFor', url])
      return agent
    },
    request: (options, onResponse) => {
      recorded.options = options
      const out = new EventEmitter() as EventEmitter & Record<string, unknown>
      out.setHeader = (name: string, value: string) => recorded.calls.push(['setHeader', name, value])
      out.removeHeader = (name: string) => recorded.calls.push(['removeHeader', name])
      out.setTimeout = (ms: number, fire: () => void) => {
        recorded.calls.push(['setTimeout', ms])
        recorded.idle = { ms, fire }
      }
      out.destroy = (error: Error) => {
        recorded.destroyed = error
        out.emit('error', error)
      }
      out.end = (body?: string) => {
        recorded.calls.push(['end', body])
        const res = respond?.(out)
        if (res) queueMicrotask(() => onResponse(res))
      }
      return out as unknown as ClientRequest
    },
  }
  return { deps, recorded }
}

const POST: AntigravityHttpRequest = {
  method: 'POST',
  url: 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
  userAgent: UA,
  authorization: 'Bearer t0k',
  body: '{"a":1}',
}

describe('antigravityFetch', () => {
  const savedTimeout = process.env.API_TIMEOUT_MS
  beforeEach(() => {
    delete process.env.API_TIMEOUT_MS
  })
  afterEach(() => {
    if (savedTimeout === undefined) delete process.env.API_TIMEOUT_MS
    else process.env.API_TIMEOUT_MS = savedTimeout
  })

  test('setHost off, the agy block in order, Connection removed after it, the body written last', async () => {
    const signal = new AbortController().signal
    const { deps, recorded } = fakeRequest(() => fakeResponse({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'data: {}\n\n' }))
    const response = await antigravityFetch({ ...POST, signal }, deps)

    expect(recorded.options).toMatchObject({
      protocol: 'https:',
      hostname: 'daily-cloudcode-pa.googleapis.com',
      port: undefined,
      path: '/v1internal:streamGenerateContent?alt=sse',
      method: 'POST',
      setHost: false,
      signal,
    })
    expect(recorded.options!.agent).toBeInstanceOf(Agent)
    expect(recorded.calls).toEqual([
      ['agentFor', POST.url],
      ['setHeader', 'Host', 'daily-cloudcode-pa.googleapis.com'],
      ['setHeader', 'User-Agent', UA],
      ['setHeader', 'Content-Length', '7'],
      ['setHeader', 'Authorization', 'Bearer t0k'],
      ['setHeader', 'Content-Type', 'application/json'],
      ['setHeader', 'Accept-Encoding', 'gzip'],
      ['removeHeader', 'Connection'],
      ['setTimeout', 600_000],
      ['end', '{"a":1}'],
    ])
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe('data: {}\n\n')
  })

  test("a body of 1 KB or more is written gzipped, with the header Go's compress/gzip writes", async () => {
    const body = JSON.stringify({ request: { contents: 'x'.repeat(4096) } })
    const { deps, recorded } = fakeRequest(() => fakeResponse({ status: 200, body: '{}' }))
    await antigravityFetch({ ...POST, body }, deps)

    const sent = recorded.calls.at(-1)![1] as Buffer
    expect(gunzipSync(sent).toString()).toBe(body)
    // No mtime, no extra flags, OS 255 (zlib writes 3): agy 1.6.0's bytes, 2026-12-17.
    expect([...sent.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])
    expect(recorded.calls).toContainEqual(['setHeader', 'Content-Length', String(sent.length)])
    expect(recorded.calls).toContainEqual(['setHeader', 'Content-Encoding', 'gzip'])
  })

  test('a port in the URL goes to the request; a GET writes no body', async () => {
    const { deps, recorded } = fakeRequest(() => fakeResponse({ status: 200, body: '{}' }))
    await antigravityFetch({ method: 'GET', url: 'http://127.0.0.1:8080/x?y=1', userAgent: 'ua' }, deps)
    expect(recorded.options).toMatchObject({ protocol: 'http:', hostname: '127.0.0.1', port: '8080', path: '/x?y=1', method: 'GET' })
    expect(recorded.calls.at(-1)).toEqual(['end', undefined])
  })

  test('a 204 and a 304 come back without a body', async () => {
    for (const status of [204, 304]) {
      const { deps } = fakeRequest(() => fakeResponse({ status, message: 'No', headers: { 'x-a': 'b' } }))
      const response = await antigravityFetch(POST, deps)
      expect([response.status, response.statusText, response.body, response.headers.get('x-a')]).toEqual([status, 'No', null, 'b'])
    }
  })

  test('a gzip body arrives decoded, without the encoding and length it no longer has', async () => {
    const zipped = gzipSync('{"cloudaicompanionProject":"p"}')
    const { deps } = fakeRequest(() =>
      fakeResponse({ status: 200, headers: { 'content-encoding': 'gzip', 'content-length': String(zipped.length), 'content-type': 'application/json' }, body: zipped }),
    )
    const response = await antigravityFetch(POST, deps)
    expect(response.headers.get('content-encoding')).toBeNull()
    expect(response.headers.get('content-length')).toBeNull()
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await response.json()).toEqual({ cloudaicompanionProject: 'p' })
  })

  test('a plain body keeps its length; a repeated header keeps every value; an undefined one is skipped', async () => {
    const { deps } = fakeRequest(() =>
      fakeResponse({ status: 200, headers: { 'content-length': '2', 'set-cookie': ['a=1', 'b=2'], 'x-none': undefined }, body: '{}' }),
    )
    const response = await antigravityFetch(POST, deps)
    expect(response.headers.get('content-length')).toBe('2')
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
    expect(response.headers.has('x-none')).toBe(false)
  })

  test('no status code reads as a 502', async () => {
    const { deps } = fakeRequest(() => fakeResponse({ body: 'x' }))
    expect((await antigravityFetch(POST, deps)).status).toBe(502)
  })

  test('a socket error rejects', async () => {
    const { deps } = fakeRequest(out => {
      queueMicrotask(() => out.emit('error', new Error('ECONNRESET')))
      return undefined
    })
    await expect(antigravityFetch(POST, deps)).rejects.toThrow('ECONNRESET')
  })

  test("the idle timeout is the shim's, and when it fires the request is destroyed and the fetch rejects", async () => {
    process.env.API_TIMEOUT_MS = '1234'
    const { deps, recorded } = fakeRequest(undefined)
    const pending = antigravityFetch(POST, deps)
    expect(recorded.idle!.ms).toBe(1234)
    recorded.idle!.fire()
    await expect(pending).rejects.toThrow('Antigravity request to daily-cloudcode-pa.googleapis.com timed out with no data.')
    expect(recorded.destroyed).toBeInstanceOf(Error)
  })
})

describe('defaultAgentFor', () => {
  const NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'] as const
  const saved = Object.fromEntries(NAMES.map(name => [name, process.env[name]]))
  beforeEach(() => {
    for (const name of NAMES) delete process.env[name]
  })
  afterEach(() => {
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })

  const URL_ = 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'

  test("no proxy: one keep-alive agent with Go's TLS settings, reused", () => {
    const agent = defaultAgentFor(URL_) as Agent & { options: Record<string, unknown>; keepAlive?: boolean }
    expect(agent).toBeInstanceOf(Agent)
    expect(agent.options).toMatchObject({ keepAlive: true, ...GO_TLS_OPTIONS })
    expect(defaultAgentFor(URL_)).toBe(agent)
  })

  test('HTTPS_PROXY: the proxy agent, one per proxy URL', () => {
    const direct = defaultAgentFor(URL_)
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128'
    const proxied = defaultAgentFor(URL_)
    expect(proxied).not.toBe(direct)
    expect(proxied).toBeInstanceOf(HttpsProxyAgent)
    expect(defaultAgentFor(URL_)).toBe(proxied)
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3129'
    expect(defaultAgentFor(URL_)).not.toBe(proxied)
  })

  test('NO_PROXY naming the host goes direct', () => {
    const direct = defaultAgentFor(URL_)
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128'
    process.env.NO_PROXY = '.googleapis.com'
    expect(defaultAgentFor(URL_)).toBe(direct)
    expect(defaultAgentFor('https://example.com/')).not.toBe(direct)
  })
})

test('the user agent in the fixtures is the one this platform maps to on linux/x64', () => {
  expect(antigravityUserAgent('linux', 'x64')).toBe(UA)
})
