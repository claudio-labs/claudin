// S3, S4, S5, S5b and S7 from the opencode tools+MCP comparison (2026-12-12),
// in WebFetch's fetch path
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Web"). The controls pin what kept working through the change.
//
// S3  — <script>/<style> bodies do not reach the markdown (Turndown used to
//       keep them).
// S4  — a 303 See Other is followed (it used to fail the fetch).
// S5  — axios is the only path, timeouts included: it carries the body cap and
//       the deadline. Before 2026-12-12 a native fetch retried after an axios
//       timeout with no body cap and no deadline of its own.
// S5b — for the same reason the SSRF-guarded DNS lookup is never skipped; the
//       native-fetch fallback skipped it.
// S7  — a binary body is saved to disk, not decoded as UTF-8 and handed on as
//       U+FFFD text.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import axios from 'axios'
import { mkdtempSync, rmSync } from 'fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import {
  clearWebFetchCache,
  getURLMarkdownContent,
  getWithPermittedRedirects,
  isPermittedRedirect,
} from 'src/tools/WebFetchTool/utils.js'

const g = globalThis as { MACRO?: unknown }
const savedMacro = g.MACRO
const realAxiosGet = axios.get
const realFetch = globalThis.fetch
let configDir: string
let priorConfigDir: string | undefined
const servers: Server[] = []

beforeAll(() => {
  // The build inlines MACRO.*; under bun test the WebFetch User-Agent reads it.
  g.MACRO = { VERSION: '0.0.0-test', DISPLAY_VERSION: '0.0.0-test' }
  priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
  configDir = mkdtempSync(join(tmpdir(), 'webfetch-safety-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  // getProjectDir is memoized by cwd alone, not by the config dir.
  getProjectDir.cache.clear?.()
})

afterEach(() => {
  axios.get = realAxiosGet
  globalThis.fetch = realFetch
  clearWebFetchCache()
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.()
    s.close()
  }
})

afterAll(() => {
  g.MACRO = savedMacro
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  getProjectDir.cache.clear?.()
  rmSync(configDir, { recursive: true, force: true })
})

/** axios.get stand-in: the preflight says allowed, the page answers with `page`. */
function stubAxios(page: { body: Uint8Array | string; contentType: string }) {
  axios.get = (async (url: string) => {
    if (url.includes('api.anthropic.com/api/web/domain_info')) {
      return { status: 200, data: { can_fetch: true } }
    }
    const data = typeof page.body === 'string' ? new TextEncoder().encode(page.body) : page.body
    return { data, status: 200, statusText: 'OK', headers: { 'content-type': page.contentType } }
  }) as typeof axios.get
}

type Route = (req: IncomingMessage, res: ServerResponse) => void
async function serve(routes: Record<string, Route>): Promise<string> {
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    // Own keys only: a request for /__proto__ or /constructor is a 404, not a call.
    const route = Object.hasOwn(routes, url) ? routes[url] : undefined
    if (route) route(req, res)
    else {
      res.writeHead(404)
      res.end('nope')
    }
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  servers.push(server)
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

describe('S3 — script and style bodies stay out of the markdown', () => {
  const HTML =
    '<html><head><style>.x{color:red}</style><script>var SECRET_JS=1;</script></head>' +
    '<body><h1>Title</h1><script>window.INLINE=2</script><p>Body text</p></body></html>'

  test('S3: script and style bodies do not reach the markdown', async () => {
    stubAxios({ body: HTML, contentType: 'text/html; charset=utf-8' })
    const out = await getURLMarkdownContent('https://s3-red.example/page', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.content).not.toContain('SECRET')
    expect(out.content).not.toContain('color:red')
    expect(out.content).not.toContain('INLINE')
  })

  test('S3 control: the visible text is converted', async () => {
    stubAxios({ body: HTML, contentType: 'text/html' })
    const out = await getURLMarkdownContent('https://s3-control.example/page', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.content).toContain('Title\n=====')
    expect(out.content).toContain('Body text')
  })
})

describe('S7 — a binary body is not decoded as text', () => {
  const PNG_ISH = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0x81, 0x9f,
  ])

  test('S7: an application/octet-stream body is saved, not turned into U+FFFD text', async () => {
    stubAxios({ body: PNG_ISH, contentType: 'application/octet-stream' })
    const out = await getURLMarkdownContent('https://s7-red.example/blob', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.persistedPath).toBeString()
    expect(out.content).not.toContain('\uFFFD')
  })

  test('S7 control: a text/plain UTF-8 body passes through intact and is not saved', async () => {
    stubAxios({ body: 'ação — ok', contentType: 'text/plain; charset=utf-8' })
    const out = await getURLMarkdownContent('https://s7-control.example/t', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.content).toBe('ação — ok')
    expect(out.persistedPath).toBeUndefined()
  })
})

// Review round 2026-12-12, R6: <noscript> is the fallback written for a
// client that runs no JavaScript, which is what WebFetch is; only script,
// style and template bodies are kept out.
describe('noscript content is page text', () => {
  test('a <noscript> fallback reaches the markdown', async () => {
    const html =
      '<html><body><div id="root"></div>' +
      '<noscript><p>You need to enable JavaScript to run this app.</p></noscript></body></html>'
    stubAxios({ body: html, contentType: 'text/html' })
    const out = await getURLMarkdownContent('https://noscript.example/app', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.content).toContain('You need to enable JavaScript to run this app.')
  })

  test('control: a <template> body stays out', async () => {
    const html = '<html><body><p>Shown</p><template><p>TEMPLATE_ONLY</p></template></body></html>'
    stubAxios({ body: html, contentType: 'text/html' })
    const out = await getURLMarkdownContent('https://template.example/page', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.content).toContain('Shown')
    expect(out.content).not.toContain('TEMPLATE_ONLY')
  })
})

// Review round 2026-12-12, R5: only a type known to be binary saves the body
// unread. Any other type is judged by the bytes — valid UTF-8 with no NUL is
// text — so a YAML spec or a text file a CDN serves as octet-stream is still
// summarized.
describe('a body is binary by a binary type or by its bytes', () => {
  const YAML = 'openapi: 3.1.0\ninfo:\n  title: Pets — API\n'

  test.each([
    'application/octet-stream',
    'application/yaml',
    'application/x-yaml',
    'application/toml',
    'application/x-sh',
    'application/x-ndjson',
  ])('UTF-8 text served as %s is passed on as text, not saved', async contentType => {
    stubAxios({ body: YAML, contentType })
    const out = await getURLMarkdownContent(`https://text-as-${contentType.replace('/', '-')}.example/f`, new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.persistedPath).toBeUndefined()
    expect(out.content).toBe(YAML)
  })

  test('control: UTF-8 bytes with a NUL under application/octet-stream are saved', async () => {
    stubAxios({ body: new Uint8Array([0x61, 0x62, 0x00, 0x63, 0x0a]), contentType: 'application/octet-stream' })
    const out = await getURLMarkdownContent('https://nul.example/blob', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.persistedPath).toBeString()
  })

  test('control: a known binary type is saved even when its bytes are ASCII', async () => {
    stubAxios({ body: '%PDF-1.4\n1 0 obj\n<< >>\nendobj\n', contentType: 'application/pdf' })
    const out = await getURLMarkdownContent('https://pdf.example/doc.pdf', new AbortController())
    if ('type' in out) throw new Error('unexpected redirect')
    expect(out.persistedPath).toBeString()
    expect(out.content).toBe('')
  })
})

describe('S4 — 303 See Other is followed like 302', () => {
  async function redirectServer(status: number): Promise<string> {
    return serve({
      '/from': (_q, r) => {
        r.writeHead(status, { location: '/to' })
        r.end()
      },
      '/to': (_q, r) => {
        r.writeHead(200, { 'content-type': 'text/plain' })
        r.end('landed')
      },
    })
  }

  test('S4: a same-host 303 is followed to its target', async () => {
    const base = await redirectServer(303)
    const res = await getWithPermittedRedirects(`${base}/from`, new AbortController().signal, isPermittedRedirect).catch(
      (e: Error) => ({ status: `threw: ${e.message}` }),
    )
    expect('status' in res ? res.status : res).toBe(200)
  })

  test('S4 control: a same-host 302 is followed', async () => {
    const base = await redirectServer(302)
    const res = await getWithPermittedRedirects(`${base}/from`, new AbortController().signal, isPermittedRedirect)
    if ('type' in res) throw new Error('unexpected redirect info')
    expect(res.status).toBe(200)
    expect(Buffer.from(res.data).toString()).toBe('landed')
  })
})

describe('S5/S5b — no unguarded native-fetch fallback after an axios timeout', () => {
  const AXIOS_TIMEOUT = () => Promise.reject(new axios.AxiosError('timeout of 60000ms exceeded', 'ECONNABORTED'))
  const ELEVEN_MB = 11 * 1024 * 1024

  test('S5: an axios timeout never yields a body past the 10 MB cap', async () => {
    const base = await serve({
      '/big': (_q, r) => {
        r.writeHead(200, { 'content-type': 'text/plain' })
        r.end(Buffer.alloc(ELEVEN_MB, 0x61))
      },
    })
    axios.get = AXIOS_TIMEOUT as typeof axios.get
    const res = await getWithPermittedRedirects(`${base}/big`, new AbortController().signal, isPermittedRedirect).catch(
      () => null,
    )
    const received = res && !('type' in res) ? (res.data as unknown as Uint8Array).byteLength : 0
    expect(received).toBeLessThanOrEqual(10 * 1024 * 1024)
  })

  test('S5: an axios timeout fails the fetch instead of hanging on a stalled body', async () => {
    const base = await serve({
      // Headers and one chunk, then silence: only a deadline ends this.
      '/stall': (_q, r) => {
        r.writeHead(200, { 'content-type': 'text/plain' })
        r.write('partial')
      },
    })
    axios.get = AXIOS_TIMEOUT as typeof axios.get
    const caller = new AbortController()
    const pending = getWithPermittedRedirects(`${base}/stall`, caller.signal, isPermittedRedirect)
    const settled = await Promise.race([
      pending.then(
        () => 'resolved',
        () => 'rejected',
      ),
      Bun.sleep(1_500).then(() => 'still pending after 1.5 s (no deadline)'),
    ])
    caller.abort()
    await pending.catch(() => {})
    expect(settled).toBe('rejected')
  })

  test('S5b: an axios timeout does not reach an address the SSRF guard blocks', async () => {
    axios.get = AXIOS_TIMEOUT as typeof axios.get
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response('iam-credentials', { status: 200 })
    }) as typeof fetch
    const res = await getWithPermittedRedirects(
      'http://169.254.169.254/latest/meta-data/',
      new AbortController().signal,
      isPermittedRedirect,
    ).catch(() => null)
    expect(urls).toEqual([])
    expect(res).toBeNull()
  })

  test('S5 control: the axios path refuses an 11 MB body (maxContentLength)', async () => {
    const base = await serve({
      '/big': (_q, r) => {
        r.writeHead(200, { 'content-type': 'text/plain' })
        r.end(Buffer.alloc(ELEVEN_MB, 0x61))
      },
    })
    await expect(
      getWithPermittedRedirects(`${base}/big`, new AbortController().signal, isPermittedRedirect),
    ).rejects.toThrow(/maxContentLength/)
  })
})
