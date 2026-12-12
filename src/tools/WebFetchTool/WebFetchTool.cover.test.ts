// Cover for WebFetchTool.ts, written ahead of the opencode-round fixes
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Web"). Pins the tool surface those fixes kept: metadata, input validation,
// the permission decision by domain, the Firecrawl and fetch paths of call(),
// the redirect report and the result block. What the fixes changed is pinned in
// WebFetchTool.redirectStatus.test.ts (the 303 label) and
// utils.fetchSafety.test.ts (binary bodies, S7): no test here asserts on a 303
// or on how a binary body is summarised.
//
// axios.get and the secondary model are swapped per test; nothing reaches the
// network.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { FirecrawlClient } from '@mendable/firecrawl-js'
import axios from 'axios'
import * as claudeShim from 'src/providers/shims/claude.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'
import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'
import { COMPACT_PROMPT, DESCRIPTION } from 'src/tools/WebFetchTool/prompt.js'
import { clearWebFetchCache } from 'src/tools/WebFetchTool/utils.js'
import { WebFetchTool } from 'src/tools/WebFetchTool/WebFetchTool.js'

const g = globalThis as { MACRO?: unknown }
const savedMacro = g.MACRO
const realAxiosGet = axios.get
const savedFirecrawl = process.env.FIRECRAWL_API_KEY
const spies: Array<{ mockRestore: () => void }> = []

beforeAll(() => {
  g.MACRO = { VERSION: '0.0.0-test', DISPLAY_VERSION: '0.0.0-test' }
})

afterEach(() => {
  axios.get = realAxiosGet
  for (const s of spies.splice(0)) s.mockRestore()
  clearWebFetchCache()
  delete process.env.FIRECRAWL_API_KEY
})

afterAll(() => {
  g.MACRO = savedMacro
  if (savedFirecrawl === undefined) delete process.env.FIRECRAWL_API_KEY
  else process.env.FIRECRAWL_API_KEY = savedFirecrawl
})

function ctx(permissionContext: ToolPermissionContext = getEmptyToolPermissionContext()): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext: permissionContext }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

function withRules(rules: { allow?: string[]; deny?: string[]; ask?: string[] }): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    alwaysAllowRules: rules.allow ? { cliArg: rules.allow } : {},
    alwaysDenyRules: rules.deny ? { cliArg: rules.deny } : {},
    alwaysAskRules: rules.ask ? { cliArg: rules.ask } : {},
  }
}

/** The preflight says allowed; every page answers `body` as `contentType`. */
function stubPage(body: string, contentType: string): string[] {
  const urls: string[] = []
  axios.get = (async (url: string) => {
    if (url.includes('api.anthropic.com/api/web/domain_info')) return { status: 200, data: { can_fetch: true } }
    urls.push(url)
    return { data: new TextEncoder().encode(body), status: 200, statusText: 'OK', headers: { 'content-type': contentType } }
  }) as typeof axios.get
  return urls
}

function haikuSays(text: string) {
  const spy = spyOn(claudeShim, 'queryHaiku').mockResolvedValue({
    message: { content: [{ type: 'text', text }] },
  } as never)
  // Another suite mock.module()s claude.js with a mock queryHaiku, and spyOn
  // hands that same mock back in a full run: drop calls it recorded there.
  spy.mockClear()
  spies.push(spy)
  return spy
}

describe('WebFetchTool metadata', () => {
  test('names, summaries and flags', async () => {
    expect(WebFetchTool.name).toBe('WebFetch')
    expect(WebFetchTool.userFacingName()).toBe('Fetch')
    expect(WebFetchTool.isConcurrencySafe()).toBe(true)
    expect(WebFetchTool.isReadOnly()).toBe(true)
    expect(WebFetchTool.shouldDefer).toBe(true)
    expect(WebFetchTool.maxResultSizeChars).toBe(50_000)
    expect(WebFetchTool.getActivityDescription?.({ url: 'https://example.com/a' })).toBe('Fetching https://example.com/a')
    expect(WebFetchTool.getActivityDescription?.({})).toBe('Fetching web page')
  })

  test('description names the host, or says "this URL" when it cannot parse', async () => {
    expect(await WebFetchTool.description({ url: 'https://docs.example/x', prompt: '' } as never)).toBe(
      'Claude wants to fetch content from docs.example',
    )
    expect(await WebFetchTool.description({ url: 'garbage', prompt: '' } as never)).toBe(
      'Claude wants to fetch content from this URL',
    )
  })

  test('the auto-classifier sees the URL, with the prompt when there is one', () => {
    expect(WebFetchTool.toAutoClassifierInput({ url: 'https://a.example/', prompt: 'sum' })).toBe('https://a.example/: sum')
    expect(WebFetchTool.toAutoClassifierInput({ url: 'https://a.example/', prompt: '' })).toBe('https://a.example/')
  })

  test('the prompt is either the compact text or the full one with the auth warning', async () => {
    const out = await WebFetchTool.prompt({} as never)
    const full = `IMPORTANT: WebFetch WILL FAIL for authenticated or private URLs. Before using this tool, check if the URL points to an authenticated service (e.g. Google Docs, Confluence, Jira, GitHub). If so, look for a specialized MCP tool that provides authenticated access.\n${DESCRIPTION}`
    expect([COMPACT_PROMPT, full]).toContain(out)
  })

  test('the input schema wants a URL and a prompt, and nothing else', () => {
    expect(WebFetchTool.inputSchema.safeParse({ url: 'https://a.example/', prompt: 'p' }).success).toBe(true)
    expect(WebFetchTool.inputSchema.safeParse({ url: 'not a url', prompt: 'p' }).success).toBe(false)
    expect(WebFetchTool.inputSchema.safeParse({ url: 'https://a.example/' }).success).toBe(false)
    expect(WebFetchTool.inputSchema.safeParse({ url: 'https://a.example/', prompt: 'p', extra: 1 }).success).toBe(false)
  })
})

describe('validateInput', () => {
  test('a URL that does not parse is refused with errorCode 1', async () => {
    const out = await WebFetchTool.validateInput!({ url: 'nope', prompt: 'p' })
    expect(out).toEqual({
      result: false,
      message: 'Error: Invalid URL "nope". The URL provided could not be parsed.',
      meta: { reason: 'invalid_url' },
      errorCode: 1,
    })
  })

  test('a parseable URL passes', async () => {
    expect(await WebFetchTool.validateInput!({ url: 'https://ok.example/', prompt: 'p' })).toEqual({ result: true })
  })
})

describe('checkPermissions', () => {
  test('a preapproved host is allowed without a rule', async () => {
    const out = await WebFetchTool.checkPermissions({ url: 'https://docs.python.org/3/', prompt: 'p' }, ctx())
    expect(out).toEqual({
      behavior: 'allow',
      updatedInput: { url: 'https://docs.python.org/3/', prompt: 'p' },
      decisionReason: { type: 'other', reason: 'Preapproved host' },
    })
  })

  test('a deny rule for the domain denies', async () => {
    const out = await WebFetchTool.checkPermissions(
      { url: 'https://evil.example/x', prompt: 'p' },
      ctx(withRules({ deny: ['WebFetch(domain:evil.example)'] })),
    )
    expect(out.behavior).toBe('deny')
    expect(out.behavior === 'deny' && out.message).toBe('WebFetch denied access to domain:evil.example.')
    expect(out.decisionReason?.type).toBe('rule')
  })

  test('an ask rule asks, with a suggestion to allow the domain locally', async () => {
    const out = await WebFetchTool.checkPermissions(
      { url: 'https://ask.example/x', prompt: 'p' },
      ctx(withRules({ ask: ['WebFetch(domain:ask.example)'] })),
    )
    expect(out.behavior).toBe('ask')
    expect(out.decisionReason?.type).toBe('rule')
    expect(out.behavior === 'ask' && out.suggestions).toEqual([
      {
        type: 'addRules',
        destination: 'localSettings',
        rules: [{ toolName: 'WebFetch', ruleContent: 'domain:ask.example' }],
        behavior: 'allow',
      },
    ])
  })

  test('an allow rule allows', async () => {
    const out = await WebFetchTool.checkPermissions(
      { url: 'https://friend.example/x', prompt: 'p' },
      ctx(withRules({ allow: ['WebFetch(domain:friend.example)'] })),
    )
    expect(out.behavior).toBe('allow')
    expect(out.decisionReason?.type).toBe('rule')
  })

  test('deny wins over allow for the same domain', async () => {
    const out = await WebFetchTool.checkPermissions(
      { url: 'https://both.example/x', prompt: 'p' },
      ctx(withRules({ allow: ['WebFetch(domain:both.example)'], deny: ['WebFetch(domain:both.example)'] })),
    )
    expect(out.behavior).toBe('deny')
  })

  test('with no rule it asks, without a decision reason', async () => {
    const out = await WebFetchTool.checkPermissions({ url: 'https://new.example/x', prompt: 'p' }, ctx())
    expect(out.behavior).toBe('ask')
    expect(out.decisionReason).toBeUndefined()
    expect(out.behavior === 'ask' && out.message).toBe(
      "Claude requested permissions to use WebFetch, but you haven't granted it yet.",
    )
    expect(out.behavior === 'ask' && out.suggestions?.[0]).toMatchObject({
      rules: [{ toolName: 'WebFetch', ruleContent: 'domain:new.example' }],
    })
  })

  test('input that fails the schema is keyed as input:, and asks', async () => {
    const out = await WebFetchTool.checkPermissions({ url: 'not a url', prompt: 'p' }, ctx())
    expect(out.behavior).toBe('ask')
    expect(out.behavior === 'ask' && out.suggestions?.[0]).toMatchObject({
      rules: [{ toolName: 'WebFetch', ruleContent: 'input:[object Object]' }],
    })
  })
})

describe('call', () => {
  test('a preapproved markdown page under the length limit is returned without the model', async () => {
    stubPage('# Docs\n\nBody', 'text/markdown; charset=utf-8')
    const haiku = haikuSays('SHOULD NOT BE USED')
    const { data } = await WebFetchTool.call({ url: 'https://docs.python.org/3/x', prompt: 'p' }, ctx())
    expect(data.result).toBe('# Docs\n\nBody')
    expect(data.code).toBe(200)
    expect(data.codeText).toBe('OK')
    expect(data.bytes).toBe(12)
    expect(data.url).toBe('https://docs.python.org/3/x')
    expect(data.durationMs).toBeGreaterThanOrEqual(0)
    expect(haiku).not.toHaveBeenCalled()
    expect(WebFetchTool.outputSchema!.safeParse(data).success).toBe(true)
  })

  test('any other page goes through the secondary model with the prompt', async () => {
    stubPage('<p>Hello</p>', 'text/html')
    const haiku = haikuSays('A greeting.')
    const { data } = await WebFetchTool.call({ url: 'https://site.example/', prompt: 'what?' }, ctx())
    expect(data.result).toBe('A greeting.')
    expect(haiku).toHaveBeenCalledTimes(1)
    const params = haiku.mock.calls[0]![0] as unknown as { userPrompt: string }
    expect(params.userPrompt).toContain('Hello')
    expect(params.userPrompt).toContain('what?')
  })

  test('a preapproved host still goes through the model when the page is not markdown', async () => {
    stubPage('<p>Ref</p>', 'text/html')
    const haiku = haikuSays('Summarised.')
    const { data } = await WebFetchTool.call({ url: 'https://docs.python.org/3/y', prompt: 'p' }, ctx())
    expect(data.result).toBe('Summarised.')
    expect(haiku).toHaveBeenCalledTimes(1)
  })

  test('a cross-host redirect is reported with the URL and prompt to fetch next', async () => {
    axios.get = (async (url: string) => {
      if (url.includes('api.anthropic.com/api/web/domain_info')) return { status: 200, data: { can_fetch: true } }
      const response = { status: 301, statusText: '', headers: { location: 'https://new-home.example/p' }, data: new Uint8Array(), config: {} }
      throw new axios.AxiosError('moved', 'ERR_BAD_RESPONSE', undefined, {}, response as never)
    }) as typeof axios.get
    const { data } = await WebFetchTool.call({ url: 'https://old-home.example/p', prompt: 'find x' }, ctx())
    expect(data.result).toBe(`REDIRECT DETECTED: The URL redirects to a different host.

Original URL: https://old-home.example/p
Redirect URL: https://new-home.example/p
Status: 301 Moved Permanently

To complete your request, I need to fetch content from the redirected URL. Please use WebFetch again with these parameters:
- url: "https://new-home.example/p"
- prompt: "find x"`)
    expect(data.bytes).toBe(Buffer.byteLength(data.result))
    expect(data.url).toBe('https://old-home.example/p')
  })

  test('with FIRECRAWL_API_KEY set, Firecrawl scrapes and the model summarises', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key'
    const scrape = spyOn(FirecrawlClient.prototype, 'scrape').mockResolvedValue({ markdown: 'scraped md' } as never)
    spies.push(scrape)
    const urls = stubPage('unused', 'text/plain')
    const haiku = haikuSays('From Firecrawl.')
    const { data } = await WebFetchTool.call({ url: 'https://fc.example/', prompt: 'p' }, ctx())
    expect(scrape).toHaveBeenCalledWith('https://fc.example/', { formats: ['markdown'] })
    expect(urls).toEqual([])
    expect(data).toMatchObject({ bytes: 10, code: 200, codeText: 'OK', result: 'From Firecrawl.', url: 'https://fc.example/' })
    const params = haiku.mock.calls[0]![0] as unknown as { userPrompt: string }
    expect(params.userPrompt).toContain('scraped md')
  })

  test('Firecrawl with no markdown in its answer summarises an empty page', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key'
    spies.push(spyOn(FirecrawlClient.prototype, 'scrape').mockResolvedValue({} as never))
    haikuSays('Nothing there.')
    const { data } = await WebFetchTool.call({ url: 'https://fc-empty.example/', prompt: 'p' }, ctx())
    expect(data.bytes).toBe(0)
    expect(data.result).toBe('Nothing there.')
  })
})

describe('mapToolResultToToolResultBlockParam', () => {
  test('the result text becomes the tool_result content', () => {
    const block = WebFetchTool.mapToolResultToToolResultBlockParam(
      { bytes: 1, code: 200, codeText: 'OK', result: 'the answer', durationMs: 3, url: 'https://a.example/' },
      'toolu_9',
    )
    expect(block).toEqual({ tool_use_id: 'toolu_9', type: 'tool_result', content: 'the answer' })
  })
})
