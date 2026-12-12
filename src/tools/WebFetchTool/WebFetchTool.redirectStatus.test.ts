// Reproduction from the opencode tools+MCP comparison (2026-12-12), S4 at the
// tool: a 303 See Other to another host fails the whole WebFetch call instead
// of reporting the redirect with its status label. The RED test asserts what
// the plan's fix gives (.claudin/plans/soft-leaping-key.md, "Web", S4); the
// controls pin the labels that already work.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import axios from 'axios'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { clearWebFetchCache } from 'src/tools/WebFetchTool/utils.js'
import { WebFetchTool } from 'src/tools/WebFetchTool/WebFetchTool.js'

const g = globalThis as { MACRO?: unknown }
const savedMacro = g.MACRO
const realAxiosGet = axios.get
const savedFirecrawl = process.env.FIRECRAWL_API_KEY

beforeAll(() => {
  g.MACRO = { VERSION: '0.0.0-test', DISPLAY_VERSION: '0.0.0-test' }
  delete process.env.FIRECRAWL_API_KEY
})

afterEach(() => {
  axios.get = realAxiosGet
  clearWebFetchCache()
})

afterAll(() => {
  g.MACRO = savedMacro
  if (savedFirecrawl === undefined) delete process.env.FIRECRAWL_API_KEY
  else process.env.FIRECRAWL_API_KEY = savedFirecrawl
})

/** The preflight says allowed; the page answers `status` with a Location to another host. */
function stubRedirect(status: number, location: string) {
  axios.get = (async (url: string) => {
    if (url.includes('api.anthropic.com/api/web/domain_info')) {
      return { status: 200, data: { can_fetch: true } }
    }
    const response = { status, statusText: '', headers: { location }, data: new Uint8Array(), config: {} }
    throw new axios.AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, {}, response as never)
  }) as typeof axios.get
}

function ctx(): ToolUseContext {
  return { abortController: new AbortController() } as unknown as ToolUseContext
}

async function callFor(url: string) {
  return WebFetchTool.call({ url, prompt: 'what is here?' }, ctx())
}

describe('WebFetch reports a cross-host redirect with its status label', () => {
  test('S4 RED: a 303 to another host is reported as "303 See Other"', async () => {
    stubRedirect(303, 'https://elsewhere.example/landing')
    const out = await callFor('https://redirect-303.example/start').catch((e: Error) => ({
      data: { code: -1, codeText: '', result: `threw: ${e.message}` },
    }))
    expect(out.data.result).toContain('Status: 303 See Other')
    expect(out.data.code).toBe(303)
    expect(out.data.codeText).toBe('See Other')
  })

  test('control: a 301 to another host is reported as "301 Moved Permanently"', async () => {
    stubRedirect(301, 'https://elsewhere.example/landing')
    const { data } = await callFor('https://redirect-301.example/start')
    expect(data.result).toContain('REDIRECT DETECTED')
    expect(data.result).toContain('Redirect URL: https://elsewhere.example/landing')
    expect(data.result).toContain('Status: 301 Moved Permanently')
    expect(data.code).toBe(301)
  })

  test('control: 302, 307 and 308 keep their labels', async () => {
    const labels: Array<[number, string]> = [
      [302, 'Found'],
      [307, 'Temporary Redirect'],
      [308, 'Permanent Redirect'],
    ]
    for (const [status, label] of labels) {
      clearWebFetchCache()
      stubRedirect(status, 'https://elsewhere.example/landing')
      const { data } = await callFor(`https://redirect-${status}.example/start`)
      expect(data.codeText).toBe(label)
      expect(data.result).toContain(`Status: ${status} ${label}`)
    }
  })
})
