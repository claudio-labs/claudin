// A gzip answer whose socket dies mid-stream (idle timeout, Esc, a reset)
// must fail the body, as a plain answer does. `res.pipe(gunzip)` did not
// forward the source's error, so the decoded stream never ended.
import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { Agent } from 'node:https'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { antigravityFetch, type AntigravityHttpDeps } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'

function depsAnswering(res: IncomingMessage): AntigravityHttpDeps {
  return {
    agentFor: () => new Agent(),
    request: (_options, onResponse) => {
      const out = new EventEmitter() as EventEmitter & Record<string, unknown>
      out.setHeader = () => {}
      out.removeHeader = () => {}
      out.setTimeout = () => {}
      out.destroy = () => {}
      out.end = () => queueMicrotask(() => onResponse(res))
      return out as unknown as ClientRequest
    },
  }
}

function fakeRes(gzip: boolean): PassThrough & IncomingMessage {
  const res = new PassThrough() as PassThrough & IncomingMessage
  Object.assign(res, {
    statusCode: 200,
    statusMessage: 'OK',
    headers: { 'content-type': 'text/event-stream', ...(gzip && { 'content-encoding': 'gzip' }) },
  })
  // Node's IncomingMessage emits 'error' only when someone listens; this
  // stands in for that so the destroy below is not an uncaught error.
  res.on('error', () => {})
  return res
}

async function readUntilSettled(response: Response): Promise<string> {
  const reader = response.body!.getReader()
  const timeout = new Promise<string>(resolve => setTimeout(() => resolve('hung'), 500))
  const drain = (async () => {
    try {
      for (;;) {
        const { done } = await reader.read()
        if (done) return 'ended'
      }
    } catch {
      return 'errored'
    }
  })()
  return Promise.race([drain, timeout])
}

const firstEvent = gzipSync('data: {"response":{"candidates":[]}}\r\n\r\n').subarray(0, 20)

test('control: a plain body errors when the socket dies mid-stream', async () => {
  const res = fakeRes(false)
  const response = await antigravityFetch({ method: 'POST', url: 'https://h.test/x', userAgent: 'ua', body: '{}' }, depsAnswering(res))
  res.write('data: {"response":{}}\r\n\r\n')
  setTimeout(() => res.destroy(new Error('aborted')), 20)
  expect(await readUntilSettled(response)).toBe('errored')
})

test('a gzip body errors when the socket dies mid-stream', async () => {
  const res = fakeRes(true)
  const response = await antigravityFetch({ method: 'POST', url: 'https://h.test/x', userAgent: 'ua', body: '{}' }, depsAnswering(res))
  res.write(firstEvent)
  setTimeout(() => res.destroy(new Error('aborted')), 20)
  expect(await readUntilSettled(response)).toBe('errored')
})
