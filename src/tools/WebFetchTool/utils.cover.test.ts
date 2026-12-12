// Cover for WebFetchTool/utils.ts, written ahead of the opencode-round fixes
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Web"). Pins only what those fixes kept: URL validation, the redirect rule,
// the domain preflight, the redirect and egress handling of the axios path, the
// cache, and the secondary-model step. What the fixes changed is pinned in
// utils.fetchSafety.test.ts (S3, S4, S5, S5b, S7): no test here reaches the
// removed native-fetch fallback, follows a 303, asserts on Turndown's
// script/style handling or on how a binary body decodes.
//
// axios.get is swapped per test (the module reads it at call time) and the
// provider and secondary-model seams are spies; nothing reaches the network.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as providers from 'src/providers/model/providers.js'
import * as claudeShim from 'src/providers/shims/claude.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import { ssrfGuardedLookup } from 'src/platform/lifecycleHooks/ssrfGuard.js'
import {
  applyPromptToMarkdown,
  checkDomainBlocklist,
  clearWebFetchCache,
  getURLMarkdownContent,
  getWebFetchCacheStats,
  getWithPermittedRedirects,
  isPermittedRedirect,
  isPreapprovedUrl,
  MAX_MARKDOWN_LENGTH,
  validateURL,
} from 'src/tools/WebFetchTool/utils.js'

const g = globalThis as { MACRO?: unknown }
const savedMacro = g.MACRO
const realAxiosGet = axios.get
const spies: Array<{ mockRestore: () => void }> = []
let configDir: string
let priorConfigDir: string | undefined

beforeAll(() => {
  g.MACRO = { VERSION: '0.0.0-test', DISPLAY_VERSION: '0.0.0-test' }
  priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
  configDir = mkdtempSync(join(tmpdir(), 'webfetch-cover-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  getProjectDir.cache.clear?.()
})

afterEach(() => {
  axios.get = realAxiosGet
  for (const s of spies.splice(0)) s.mockRestore()
  clearWebFetchCache()
})

afterAll(() => {
  g.MACRO = savedMacro
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  getProjectDir.cache.clear?.()
  rmSync(configDir, { recursive: true, force: true })
})

function asFirstParty(): void {
  spies.push(spyOn(providers, 'getAPIProvider').mockReturnValue('firstParty'))
}

type GetCall = { url: string; config: Record<string, unknown> | undefined }

/** axios.get stand-in: `answer` decides each request; every call is recorded. */
function stubAxios(answer: (url: string) => unknown): GetCall[] {
  const calls: GetCall[] = []
  axios.get = (async (url: string, config?: Record<string, unknown>) => {
    calls.push({ url, config })
    const out = answer(url)
    if (out instanceof Error) throw out
    return out
  }) as typeof axios.get
  return calls
}

function page(body: string | Uint8Array, contentType: string, status = 200) {
  const data = typeof body === 'string' ? new TextEncoder().encode(body) : body
  return { data, status, statusText: status === 200 ? 'OK' : 'X', headers: { 'content-type': contentType } }
}

function httpError(status: number, headers: Record<string, string> = {}) {
  const response = { status, statusText: '', headers, data: new Uint8Array(), config: {} }
  return new axios.AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, {}, response as never)
}

const PREFLIGHT_OK = { status: 200, data: { can_fetch: true } }
const isPreflight = (url: string) => url.includes('api.anthropic.com/api/web/domain_info')

function haikuAnswers(impl: (params: { userPrompt: string; signal: AbortSignal }) => Promise<unknown>) {
  const spy = spyOn(claudeShim, 'queryHaiku').mockImplementation(impl as never)
  // Another suite mock.module()s claude.js with a mock queryHaiku, and spyOn
  // hands that same mock back in a full run: drop calls it recorded there.
  spy.mockClear()
  spies.push(spy)
  return spy
}

describe('validateURL', () => {
  test('accepts an ordinary public URL', () => {
    expect(validateURL('https://example.com/a?b=c')).toBe(true)
  })

  test('refuses an over-long URL, an unparseable one, credentials and single-label hosts', () => {
    expect(validateURL(`https://example.com/${'a'.repeat(2001)}`)).toBe(false)
    expect(validateURL('not a url')).toBe(false)
    expect(validateURL('https://user:pw@example.com/')).toBe(false)
    expect(validateURL('https://user@example.com/')).toBe(false)
    expect(validateURL('http://localhost/')).toBe(false)
  })
})

describe('isPreapprovedUrl', () => {
  test('a preapproved documentation host is recognised', () => {
    expect(isPreapprovedUrl('https://docs.python.org/3/library/')).toBe(true)
  })

  test('an arbitrary host and an unparseable URL are not', () => {
    expect(isPreapprovedUrl('https://not-preapproved.example/')).toBe(false)
    expect(isPreapprovedUrl('::nope')).toBe(false)
  })
})

describe('isPermittedRedirect', () => {
  test('same host with a new path, and adding or removing www., are permitted', () => {
    expect(isPermittedRedirect('https://example.com/a', 'https://example.com/b?c=1')).toBe(true)
    expect(isPermittedRedirect('https://example.com/a', 'https://www.example.com/a')).toBe(true)
    expect(isPermittedRedirect('https://www.example.com/a', 'https://example.com/a')).toBe(true)
  })

  test('a protocol, port, credential or host change is not', () => {
    expect(isPermittedRedirect('https://example.com/', 'http://example.com/')).toBe(false)
    expect(isPermittedRedirect('https://example.com/', 'https://example.com:8443/')).toBe(false)
    expect(isPermittedRedirect('https://example.com/', 'https://u:p@example.com/')).toBe(false)
    expect(isPermittedRedirect('https://example.com/', 'https://evil.example/')).toBe(false)
    expect(isPermittedRedirect('https://example.com/', 'https://sub.example.com/')).toBe(false)
  })

  test('an unparseable URL is not', () => {
    expect(isPermittedRedirect('nope', 'https://example.com/')).toBe(false)
  })
})

describe('checkDomainBlocklist', () => {
  test('a third-party provider skips the first-party preflight', async () => {
    spies.push(spyOn(providers, 'getAPIProvider').mockReturnValue('openai' as never))
    const calls = stubAxios(() => PREFLIGHT_OK)
    expect(await checkDomainBlocklist('example.com')).toEqual({ status: 'allowed' })
    expect(calls).toEqual([])
  })

  test('first party: an allowed domain is asked once, then served from the cache', async () => {
    asFirstParty()
    const calls = stubAxios(() => PREFLIGHT_OK)
    expect(await checkDomainBlocklist('cached.example')).toEqual({ status: 'allowed' })
    expect(await checkDomainBlocklist('cached.example')).toEqual({ status: 'allowed' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.anthropic.com/api/web/domain_info?domain=cached.example')
    expect(calls[0]!.config).toEqual({ timeout: 10_000 })
  })

  test('first party: can_fetch false is blocked, and a blocked answer is not cached', async () => {
    asFirstParty()
    const calls = stubAxios(() => ({ status: 200, data: { can_fetch: false } }))
    expect(await checkDomainBlocklist('blocked.example')).toEqual({ status: 'blocked' })
    expect(await checkDomainBlocklist('blocked.example')).toEqual({ status: 'blocked' })
    expect(calls).toHaveLength(2)
  })

  test('first party: a non-200 answer or a thrown request is check_failed', async () => {
    asFirstParty()
    stubAxios(() => ({ status: 204, data: {} }))
    const odd = await checkDomainBlocklist('odd.example')
    expect(odd.status).toBe('check_failed')
    expect(odd.status === 'check_failed' && odd.error.message).toBe('Domain check returned status 204')

    stubAxios(() => new Error('network down'))
    const down = await checkDomainBlocklist('down.example')
    expect(down.status).toBe('check_failed')
    expect(down.status === 'check_failed' && down.error.message).toBe('network down')
  })
})

describe('getWithPermittedRedirects (axios path)', () => {
  test('sends the guarded request config: no auto-redirects, the 10 MB cap, the SSRF lookup, a UA', async () => {
    const calls = stubAxios(() => page('ok', 'text/plain'))
    const signal = new AbortController().signal
    const res = await getWithPermittedRedirects('https://example.com/x', signal, isPermittedRedirect)
    expect('type' in res).toBe(false)
    const config = calls[0]!.config!
    expect(config.signal).toBe(signal)
    expect(config.maxRedirects).toBe(0)
    expect(config.maxContentLength).toBe(10 * 1024 * 1024)
    expect(config.responseType).toBe('arraybuffer')
    expect(config.timeout).toBe(60_000)
    expect(config.lookup).toBe(ssrfGuardedLookup)
    const headers = config.headers as Record<string, string>
    expect(headers.Accept).toBe('text/markdown, text/html, */*')
    expect(headers['User-Agent']).toStartWith('Claudin-User (')
  })

  test('a same-host redirect is followed, resolving a relative Location', async () => {
    const calls = stubAxios(url =>
      url.endsWith('/from') ? httpError(301, { location: '/to?x=1' }) : page('landed', 'text/plain'),
    )
    const res = await getWithPermittedRedirects('https://example.com/from', new AbortController().signal, isPermittedRedirect)
    expect(calls.map(c => c.url)).toEqual(['https://example.com/from', 'https://example.com/to?x=1'])
    expect('type' in res).toBe(false)
  })

  test('a redirect the checker refuses comes back as redirect info, not followed', async () => {
    const calls = stubAxios(() => httpError(307, { location: 'https://other.example/landing' }))
    const res = await getWithPermittedRedirects('https://example.com/from', new AbortController().signal, isPermittedRedirect)
    expect(res).toEqual({
      type: 'redirect',
      originalUrl: 'https://example.com/from',
      redirectUrl: 'https://other.example/landing',
      statusCode: 307,
    })
    expect(calls).toHaveLength(1)
  })

  test('a redirect without a Location header fails', async () => {
    stubAxios(() => httpError(302))
    await expect(
      getWithPermittedRedirects('https://example.com/from', new AbortController().signal, isPermittedRedirect),
    ).rejects.toThrow('Redirect missing Location header')
  })

  test('a same-host redirect loop stops after 10 hops', async () => {
    let hop = 0
    const calls = stubAxios(() => httpError(308, { location: `/hop-${++hop}` }))
    await expect(
      getWithPermittedRedirects('https://example.com/start', new AbortController().signal, isPermittedRedirect),
    ).rejects.toThrow('Too many redirects (exceeded 10)')
    expect(calls).toHaveLength(11)
  })

  test('a 403 from the egress proxy becomes EGRESS_BLOCKED naming the host', async () => {
    stubAxios(() => httpError(403, { 'x-proxy-error': 'blocked-by-allowlist' }))
    const err = await getWithPermittedRedirects(
      'https://walled.example/x',
      new AbortController().signal,
      isPermittedRedirect,
    ).catch((e: Error) => e)
    expect((err as Error).name).toBe('EgressBlockedError')
    expect(JSON.parse((err as Error).message)).toEqual({
      error_type: 'EGRESS_BLOCKED',
      domain: 'walled.example',
      message: 'Access to walled.example is blocked by the network egress proxy.',
    })
  })

  test('any other HTTP error is rethrown as is', async () => {
    const plain403 = httpError(403)
    stubAxios(() => plain403)
    await expect(
      getWithPermittedRedirects('https://example.com/x', new AbortController().signal, isPermittedRedirect),
    ).rejects.toBe(plain403)

    const boom = new Error('not an axios error')
    stubAxios(() => boom)
    await expect(
      getWithPermittedRedirects('https://example.com/y', new AbortController().signal, isPermittedRedirect),
    ).rejects.toBe(boom)
  })
})

describe('getURLMarkdownContent', () => {
  test('an invalid URL is refused before any request', async () => {
    const calls = stubAxios(() => PREFLIGHT_OK)
    await expect(getURLMarkdownContent('http://localhost/', new AbortController())).rejects.toThrow('Invalid URL')
    expect(calls).toEqual([])
  })

  test('http is upgraded to https, and text/plain comes back as is with its metadata', async () => {
    const calls = stubAxios(url => (isPreflight(url) ? PREFLIGHT_OK : page('plain body', 'text/plain')))
    const out = await getURLMarkdownContent('http://upgrade.example/p', new AbortController())
    expect(calls.filter(c => !isPreflight(c.url)).map(c => c.url)).toEqual(['https://upgrade.example/p'])
    expect(out).toEqual({
      bytes: 10,
      code: 200,
      codeText: 'OK',
      content: 'plain body',
      contentType: 'text/plain',
      persistedPath: undefined,
      persistedSize: undefined,
    })
  })

  test('HTML is converted to markdown', async () => {
    stubAxios(url =>
      isPreflight(url) ? PREFLIGHT_OK : page('<h2>Sub</h2><p>Hello <b>bold</b> <a href="/x">link</a></p>', 'text/html'),
    )
    const out = await getURLMarkdownContent('https://html.example/', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.content).toBe('Sub\n---\n\nHello **bold** [link](/x)')
  })

  test('a second request for the same URL is served from the cache', async () => {
    const calls = stubAxios(url => (isPreflight(url) ? PREFLIGHT_OK : page('once', 'text/plain')))
    const first = await getURLMarkdownContent('https://cache.example/a', new AbortController())
    const second = await getURLMarkdownContent('https://cache.example/a', new AbortController())
    expect(second).toEqual(first)
    expect(calls.filter(c => !isPreflight(c.url))).toHaveLength(1)
    expect(getWebFetchCacheStats().hits).toBeGreaterThanOrEqual(1)
  })

  test('a cross-host redirect is handed back for the caller to report', async () => {
    stubAxios(url => (isPreflight(url) ? PREFLIGHT_OK : httpError(301, { location: 'https://moved.example/' })))
    const out = await getURLMarkdownContent('https://old.example/', new AbortController())
    expect(out).toEqual({
      type: 'redirect',
      originalUrl: 'https://old.example/',
      redirectUrl: 'https://moved.example/',
      statusCode: 301,
    })
  })

  test('first party: a blocked domain fails with the user-facing message and no fetch', async () => {
    asFirstParty()
    const calls = stubAxios(url => (isPreflight(url) ? { status: 200, data: { can_fetch: false } } : page('x', 'text/plain')))
    await expect(getURLMarkdownContent('https://nope.example/', new AbortController())).rejects.toThrow(
      'Claudin is unable to fetch from nope.example',
    )
    expect(calls.filter(c => !isPreflight(c.url))).toEqual([])
  })

  test('first party: a failed preflight fails with the network-policy message', async () => {
    asFirstParty()
    stubAxios(url => (isPreflight(url) ? new Error('dns') : page('x', 'text/plain')))
    await expect(getURLMarkdownContent('https://unsure.example/', new AbortController())).rejects.toThrow(
      'Unable to verify if domain unsure.example is safe to fetch',
    )
  })

  test('a binary content type is saved to disk with its raw bytes', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00, 0xff])
    stubAxios(url => (isPreflight(url) ? PREFLIGHT_OK : page(pdf, 'application/pdf')))
    const out = await getURLMarkdownContent('https://pdf.example/doc.pdf', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.persistedPath).toEndWith('.pdf')
    expect(out.persistedSize).toBe(pdf.length)
    expect(out.bytes).toBe(pdf.length)
    expect(new Uint8Array(readFileSync(out.persistedPath!))).toEqual(pdf)
  })
})

describe('applyPromptToMarkdown', () => {
  test('returns the secondary model text, built from the content and the prompt', async () => {
    const haiku = haikuAnswers(async () => ({ message: { content: [{ type: 'text', text: 'SUMMARY' }] } }))
    const out = await applyPromptToMarkdown('what is it?', 'page body', new AbortController().signal, false)
    expect(out).toBe('SUMMARY')
    const params = haiku.mock.calls[0]![0] as unknown as { userPrompt: string; options: { querySource: string } }
    expect(params.userPrompt).toContain('page body')
    expect(params.userPrompt).toContain('what is it?')
    expect(params.options.querySource).toBe('web_fetch_apply')
  })

  test('content past MAX_MARKDOWN_LENGTH is truncated with a marker before it reaches the model', async () => {
    const haiku = haikuAnswers(async () => ({ message: { content: [{ type: 'text', text: 'ok' }] } }))
    await applyPromptToMarkdown('p', 'x'.repeat(MAX_MARKDOWN_LENGTH + 50), new AbortController().signal, true)
    const params = haiku.mock.calls[0]![0] as unknown as { userPrompt: string }
    expect(params.userPrompt).toContain('[Content truncated due to length...]')
    expect(params.userPrompt).not.toContain('x'.repeat(MAX_MARKDOWN_LENGTH + 1))
  })

  test('a model error, an empty answer and a non-text block all fall back to the raw content', async () => {
    const fallbackHead = '[Secondary-model summarization unavailable'
    haikuAnswers(async () => {
      throw new Error('model rejected')
    })
    const failed = await applyPromptToMarkdown('p', 'RAW-1', new AbortController().signal, false)
    expect(failed).toStartWith(fallbackHead)
    expect(failed).toEndWith('\n\nRAW-1')

    for (const s of spies.splice(0)) s.mockRestore()
    haikuAnswers(async () => ({ message: { content: [] } }))
    expect(await applyPromptToMarkdown('p', 'RAW-2', new AbortController().signal, false)).toEndWith('RAW-2')

    for (const s of spies.splice(0)) s.mockRestore()
    haikuAnswers(async () => ({ message: { content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }] } }))
    const nonText = await applyPromptToMarkdown('p', 'RAW-3', new AbortController().signal, false)
    expect(nonText).toStartWith(fallbackHead)
    expect(nonText).toEndWith('RAW-3')
  })

  test('an abort from the model call propagates instead of falling back', async () => {
    haikuAnswers(async () => {
      const e = new Error('aborted')
      e.name = 'AbortError'
      throw e
    })
    await expect(applyPromptToMarkdown('p', 'c', new AbortController().signal, false)).rejects.toThrow('aborted')
  })

  test('an already-aborted signal rejects at once', async () => {
    haikuAnswers(() => new Promise(() => {}))
    const ctrl = new AbortController()
    ctrl.abort()
    const err = await applyPromptToMarkdown('p', 'c', ctrl.signal, false).catch((e: Error) => e)
    expect((err as Error).name).toBe('AbortError')
  })

  test('an abort while the model runs rejects', async () => {
    const ctrl = new AbortController()
    haikuAnswers(() => {
      setTimeout(() => ctrl.abort(), 5)
      return new Promise(() => {})
    })
    const err = await applyPromptToMarkdown('p', 'c', ctrl.signal, false).catch((e: Error) => e)
    expect((err as Error).name).toBe('AbortError')
  })

  test('an answer that lands after the signal aborted is discarded', async () => {
    const ctrl = new AbortController()
    haikuAnswers(async () => {
      ctrl.abort()
      return { message: { content: [{ type: 'text', text: 'late' }] } }
    })
    const err = await applyPromptToMarkdown('p', 'c', ctrl.signal, false).catch((e: Error) => e)
    expect((err as Error).name).toBe('AbortError')
  })
})
