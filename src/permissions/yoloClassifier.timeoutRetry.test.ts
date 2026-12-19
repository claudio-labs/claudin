/**
 * A classification that runs past its wall-clock budget, in an interactive
 * session: tried once more before anything is decided.
 *
 * classifyYoloAction races the classification against
 * getClassifierTimeoutMs() (60 s) and reports `timedOut` on expiry. The
 * interactive caller asks for one more attempt (`retryOnTimeout`); headless
 * keeps the single budget its denial-with-retry-guidance already accounts for.
 * In the 12-07..18 Mac corpus a timeout became a manual prompt that sat 34
 * min, 47 min and 12.2 h.
 *
 * Harness: a local HTTP server standing in for the API, the idiom of
 * yoloClassifier.stallBudget.test.ts (no mock.module, no network).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'

import {
  __setClassifierPromptsForTests,
  classifyYoloAction,
  formatActionForClassifier,
  isClassifierBundled,
} from 'src/permissions/yoloClassifier.js'
import { enableConfigs } from 'src/platform/config/config.js'
import { invalidateClientCache } from 'src/providers/transport/clientCache.js'
import type { Message } from 'src/shared/types/message.js'
import type { ToolPermissionContext, Tools } from 'src/tools/Tool.js'

/** One classification's wall-clock budget, scaled down from 60 s. */
const BUDGET_MS = 500
/** Per-request timeout well past the budget, and no SDK retry: one round = one request. */
const REQUEST_TIMEOUT_MS = 10_000

/** What the fake upstream does with each request, in arrival order; the last entry repeats. */
type Reply = 'stall' | 'allow' | 'block' | 'error500'
let script: Reply[] = ['allow']
let requestCount = 0

let server: Server
const openSockets = new Set<Socket>()
const parked = new Set<ServerResponse>()
const savedEnv: Record<string, string | undefined> = {}
let configDir = ''

function setEnv(key: string, value: string): void {
  savedEnv[key] = process.env[key]
  process.env[key] = value
}

function message(text: string): string {
  return JSON.stringify({
    id: 'msg_retry',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  })
}

function handler(req: IncomingMessage, res: ServerResponse): void {
  const reply = script[Math.min(requestCount, script.length - 1)]!
  requestCount++
  req.resume()
  if (reply === 'stall') {
    parked.add(res)
    return
  }
  if (reply === 'error500') {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }))
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(message(reply === 'allow' ? '<block>no</block>' : '<block>yes</block><reason>the classifier says no</reason>'))
}

beforeAll(async () => {
  ;(globalThis as { MACRO?: Record<string, unknown> }).MACRO ??= {
    VERSION: '99.0.0',
    DISPLAY_VERSION: '0.0.0-test',
    BUILD_TIME: new Date().toISOString(),
    ISSUES_EXPLAINER: '',
    PACKAGE_URL: '@claudin/test',
    NATIVE_PACKAGE_URL: undefined,
  }

  server = createServer(handler)
  server.on('connection', socket => {
    openSockets.add(socket)
    socket.on('close', () => openSockets.delete(socket))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  configDir = mkdtempSync(join(tmpdir(), 'classifier-retry-'))
  setEnv('CLAUDIN_CONFIG_DIR', configDir)
  setEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${port}`)
  setEnv('ANTHROPIC_API_KEY', 'sk-ant-test-key-not-real')
  setEnv('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-token-not-real')
  setEnv('API_TIMEOUT_MS', String(REQUEST_TIMEOUT_MS))
  setEnv('CLAUDIN_MAX_RETRIES', '0')
  setEnv('CLAUDIN_AUTO_MODE_CLASSIFIER_TIMEOUT_MS', String(BUDGET_MS))
  setEnv('HTTP_PROXY', '')
  setEnv('HTTPS_PROXY', '')
  setEnv('http_proxy', '')
  setEnv('https_proxy', '')
  setEnv('NO_PROXY', '127.0.0.1,localhost')

  enableConfigs()

  const promptDir = join(import.meta.dir, 'yolo-classifier-prompts')
  __setClassifierPromptsForTests({
    basePrompt: readFileSync(join(promptDir, 'auto_mode_system_prompt.txt'), 'utf-8'),
    externalTemplate: readFileSync(join(promptDir, 'permissions_external.txt'), 'utf-8'),
  })
  expect(isClassifierBundled()).toBe(true)
})

afterAll(async () => {
  __setClassifierPromptsForTests(null)
  for (const res of parked) res.destroy()
  parked.clear()
  for (const socket of openSockets) socket.destroy()
  openSockets.clear()
  await new Promise<void>(resolve => {
    server.close(() => resolve())
  })
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  invalidateClientCache()
  rmSync(configDir, { recursive: true, force: true })
})

beforeEach(() => {
  requestCount = 0
  invalidateClientCache()
})

const tools = [
  {
    name: 'Bash',
    aliases: [],
    toAutoClassifierInput(input: Record<string, unknown>) {
      return String(input.command ?? '')
    },
  },
] as unknown as Tools

const ctx = {
  mode: 'auto',
  additionalWorkingDirectories: new Map(),
  alwaysAllowRules: {},
  alwaysDenyRules: {},
  alwaysAskRules: {},
  isBypassPermissionsModeAvailable: false,
} as ToolPermissionContext

const transcript: Message[] = [
  { type: 'user', message: { role: 'user', content: 'check the dns config' } } as unknown as Message,
]

/** classifyYoloAction with its options argument, as permissions.ts calls it. */
const classifyWithOptions = classifyYoloAction as unknown as (
  ...args: [...Parameters<typeof classifyYoloAction>, { retryOnTimeout?: boolean }]
) => ReturnType<typeof classifyYoloAction>

async function classify(
  replies: Reply[],
  { signal = new AbortController().signal, retryOnTimeout = true }: { signal?: AbortSignal; retryOnTimeout?: boolean } = {},
) {
  script = replies
  const start = Date.now()
  const result = await classifyWithOptions(
    transcript,
    formatActionForClassifier('Bash', { command: 'ls config/' }),
    tools,
    ctx,
    signal,
    [],
    { retryOnTimeout },
  )
  return { result, elapsed: Date.now() - start, requests: requestCount }
}

describe('a classification that runs past its budget', () => {
  test('is classified once more, and a second attempt that answers decides', async () => {
    const { result, requests } = await classify(['stall', 'allow'])
    expect({ requests, timedOut: result.timedOut ?? false, shouldBlock: result.shouldBlock }).toEqual({
      requests: 2,
      timedOut: false,
      shouldBlock: false,
    })
  }, 20_000)

  test('once only: two stalled attempts end as a timeout after two budgets, their durations summed', async () => {
    const { result, requests, elapsed } = await classify(['stall'])
    expect(result.timedOut).toBe(true)
    expect(result.unavailable).toBe(true)
    expect(requests).toBe(2)
    expect(elapsed).toBeGreaterThanOrEqual(2 * BUDGET_MS - 100)
    expect(elapsed).toBeLessThan(3 * BUDGET_MS)
    expect(result.durationMs).toBe(2 * BUDGET_MS)
  }, 20_000)

  test('without retryOnTimeout (headless) a stalled classification is a timeout after one budget', async () => {
    const { result, elapsed, requests } = await classify(['stall'], { retryOnTimeout: false })
    expect(requests).toBe(1)
    expect(result).toMatchObject({ timedOut: true, unavailable: true, shouldBlock: true })
    expect(elapsed).toBeGreaterThanOrEqual(BUDGET_MS - 100)
  }, 20_000)

  test('an allow is one request and no block', async () => {
    const { result, requests } = await classify(['allow'])
    expect(result.shouldBlock).toBe(false)
    expect(result.timedOut ?? false).toBe(false)
    expect(requests).toBe(1)
  }, 20_000)

  test('a block is a verdict, not classified again', async () => {
    // Every reply blocks: the fast stage and the thinking stage it escalates to.
    const { result } = await classify(['block'])
    expect(result.shouldBlock).toBe(true)
    expect(result.unavailable ?? false).toBe(false)
    expect(result.timedOut ?? false).toBe(false)
  }, 20_000)

  test('a non-timeout `unavailable` (HTTP 500) is not classified again', async () => {
    const { result, requests } = await classify(['error500', 'allow'])
    expect(result).toMatchObject({ shouldBlock: true, unavailable: true })
    expect(result.timedOut ?? false).toBe(false)
    expect(requests).toBe(1)
  }, 20_000)

  test('an abort during the wait is not a timeout and starts no second attempt', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort('user-cancel'), 150)
    const { result, requests, elapsed } = await classify(['stall'], { signal: controller.signal })
    clearTimeout(timer)
    expect(elapsed).toBeLessThan(BUDGET_MS)
    expect(result.timedOut ?? false).toBe(false)
    expect(requests).toBe(1)
  }, 20_000)
})
