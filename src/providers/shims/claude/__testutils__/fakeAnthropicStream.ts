// Network-boundary harness for driving queryModel (claude/streaming.ts) end
// to end, written for streaming.cover.test.ts and its sibling suites.
//
// The seam is the one nonStreamingRequest.test.ts already uses: a spy on
// getCachedAnthropicClient hands withRetry a fake client, so no credentials,
// OAuth refresh or fetch are ever reached. What the fake returns is built
// with the SDK's own pieces — a `Stream.fromSSEResponse` over an SSE body, and
// errors from `APIError.generate` — so the event parsing, an `event: error`
// frame and the abort semantics are the real ones. The body is tied to the
// request's AbortController the way fetch's is: aborting it errors the body
// with an AbortError, which the SDK turns into a clean end of iteration.
//
// Process-global state, all put back by `useStreamingHarness()`:
//   - the environment (snapshotted whole; a list of variables that change the
//     request is cleared so the developer's shell cannot steer it),
//   - an `anthropic` provider profile pinned in the in-memory test config
//     (and the memoized per-model beta lists, which depend on it), and the
//     config's clientDataCache,
//   - the memoized tool schemas (toolToAPISchema), put back to what they were,
//   - globalThis.MACRO, set only when no earlier suite did,
//   - CLAUDIN_SIMPLE=1 so isClaudeAISubscriber() never asks the OS keyring,
//   - CLAUDIN_CONFIG_DIR and the diagnostics file in a temp dir,
//   - the beta-header latches, the keep-alive chains, the fast-mode cooldown,
//     the adopted-beta rejections, the session cost counters, and the two
//     STATE fields queryModel writes (last main request id, last completion).
//
// NOT a `.test` file — it exports helpers, it does not register tests.

import { afterAll, afterEach, beforeAll, spyOn } from 'bun:test'
import type Anthropic from '@anthropic-ai/sdk'
import { APIError } from '@anthropic-ai/sdk'
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { Stream } from '@anthropic-ai/sdk/streaming.mjs'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _resetKeepAliveForTesting } from 'src/agent/cache/anthropic/keepAlive.js'
import { getToolSchemaCache } from 'src/agent/tools/toolSchemaCache.js'
import { resetCostState, resetCostStateOwnerForTesting } from 'src/agent/cost-tracker.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { asSystemPrompt, type SystemPrompt } from 'src/agent/systemPromptType.js'
import {
  clearBetaHeaderLatches,
  getModelStrings,
  resetModelStringsForTestingOnly,
  setModelStrings,
} from 'src/platform/bootstrap/state.js'
import { STATE } from 'src/platform/bootstrap/state/store.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { clearOAuthTokenCache } from 'src/providers/auth/auth.js'
import { clearFastModeCooldown } from 'src/providers/fastMode.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { clearProviderRateLimit } from 'src/providers/rateLimitState.js'
import { _resetAdoptedBetaRejectionsForTesting } from 'src/providers/transport/adoptedBetas.js'
import { clearBetasCaches } from 'src/providers/transport/betas.js'
import * as clientCache from 'src/providers/transport/clientCache.js'
import type { Options } from 'src/providers/shims/claude/types.js'
import type {
  AssistantMessage,
  Message,
  StreamEvent,
  SystemAPIErrorMessage,
} from 'src/shared/types/message.js'
import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'

/** A model with thinking, effort and fast mode: the widest request shape. */
export const COVER_MODEL = 'claude-opus-4-7'

// ---------------------------------------------------------------------------
// Scripted responses.

export type StreamScript = {
  kind: 'stream'
  /** SSE events, sent in order as `event: <type>` frames. */
  events: readonly Record<string, unknown>[]
  requestId?: string
  headers?: Record<string, string>
  /** Wait this long before the first frame (a slow first byte). */
  delayBeforeMs?: number
  /** After the events, keep the body open until the request is aborted. */
  hang?: boolean
  /** After the events, error the body with this (a dropped connection). */
  failWith?: unknown
  /** After the events, send an SSE `event: error` frame with this body. */
  errorEvent?: Record<string, unknown>
  /** What the body errors with once the request is aborted. Default: fetch's
   * AbortError, which the SDK Stream turns into a clean end of iteration. */
  abortError?: unknown
}
/** The request itself fails: `create(...).withResponse()` rejects. */
export type RejectScript = { kind: 'reject'; error: unknown }
/** A non-streaming answer (the fallback path). */
export type MessageScript = { kind: 'message'; message: BetaMessage }
export type Script = StreamScript | RejectScript | MessageScript

export type CreateCall = {
  params: Record<string, unknown>
  options: { signal?: AbortSignal; headers?: Record<string, string>; timeout?: number }
}
export type ClientRequest = Parameters<typeof clientCache.getCachedAnthropicClient>[1]

const scripts: Script[] = []
export const createCalls: CreateCall[] = []
export const clientRequests: ClientRequest[] = []
/** The request AbortControllers the fake handed to the SDK Stream, in order. */
export const streamControllers: AbortController[] = []

export function script(...next: Script[]): void {
  scripts.push(...next)
}

export function streamOf(events: readonly Record<string, unknown>[], extra: Omit<StreamScript, 'kind' | 'events'> = {}): StreamScript {
  return { kind: 'stream', events, ...extra }
}

const ENCODER = new TextEncoder()

function frame(event: string, data: unknown): Uint8Array {
  return ENCODER.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function sseBody(s: StreamScript, signal: AbortSignal): ReadableStream<Uint8Array> {
  const frames = s.events.map(e => frame(String(e.type), e))
  if (s.errorEvent) frames.push(frame('error', s.errorEvent))
  let next = 0
  let delayed = s.delayBeforeMs === undefined
  const aborted = (): unknown => s.abortError ?? new DOMException('The operation was aborted.', 'AbortError')
  return new ReadableStream<Uint8Array>(
    {
      // fetch errors the body from an abort listener it adds when the request
      // is made. The SDK (since 1.18) adds one of its own when it starts
      // reading and cancels its reader there, which ends the read cleanly; so
      // ours must be registered first, or `abortError` never reaches the SDK.
      start(c) {
        if (s.hang) signal.addEventListener('abort', () => c.error(aborted()), { once: true })
      },
      async pull(c) {
        if (!delayed) {
          delayed = true
          await new Promise(resolve => setTimeout(resolve, s.delayBeforeMs))
        }
        if (signal.aborted) {
          c.error(aborted())
          return
        }
        if (next < frames.length) {
          c.enqueue(frames[next++]!)
          return
        }
        if (s.failWith !== undefined) {
          c.error(s.failWith)
          return
        }
        if (s.hang) {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
          return
        }
        c.close()
      },
    },
    { highWaterMark: 0 },
  )
}

type Thenable<T> = PromiseLike<T> & { withResponse: () => Promise<{ data: unknown; response: Response; request_id: string | null }> }

function create(params: Record<string, unknown>, options: CreateCall['options'] = {}): Thenable<unknown> {
  createCalls.push({ params, options })
  const s = scripts.shift()
  const wantsStream = params.stream === true
  const result = (async () => {
    if (!s) throw new Error(`fake Anthropic client: no script left for request #${createCalls.length}`)
    if (s.kind === 'reject') throw s.error
    if (wantsStream !== (s.kind === 'stream')) {
      throw new Error(`fake Anthropic client: request #${createCalls.length} is ${wantsStream ? 'streaming' : 'non-streaming'} but the script is '${s.kind}'`)
    }
    if (s.kind === 'message') {
      return { data: s.message as unknown, response: new Response(null), request_id: null }
    }
    // The SDK ties one AbortController to each request and aborts it when the
    // caller's signal aborts; the Stream exposes it as `controller`.
    const controller = new AbortController()
    if (options.signal?.aborted) controller.abort()
    options.signal?.addEventListener('abort', () => controller.abort(), { once: true })
    streamControllers.push(controller)
    const response = new Response(sseBody(s, controller.signal), {
      headers: { 'content-type': 'text/event-stream', ...s.headers },
    })
    return {
      data: Stream.fromSSEResponse(response, controller) as unknown,
      response,
      request_id: s.requestId ?? null,
    }
  })()
  return {
    withResponse: () => result,
    then: (onFulfilled, onRejected) => result.then(r => r.data).then(onFulfilled, onRejected),
  }
}

const fakeClient = { beta: { messages: { create } } } as unknown as Anthropic

// ---------------------------------------------------------------------------
// Builders for the SSE events the Messages API sends.

type Usage = Record<string, unknown>

export function messageStart(overrides: { usage?: Usage; id?: string; model?: string; extra?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    type: 'message_start',
    message: {
      id: overrides.id ?? 'msg_cover',
      type: 'message',
      role: 'assistant',
      model: overrides.model ?? COVER_MODEL,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 100,
        output_tokens: 1,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 300,
        ...overrides.usage,
      },
      ...overrides.extra,
    },
  }
}

export function blockStart(index: number, contentBlock: Record<string, unknown>): Record<string, unknown> {
  return { type: 'content_block_start', index, content_block: contentBlock }
}

export function blockDelta(index: number, delta: Record<string, unknown>): Record<string, unknown> {
  return { type: 'content_block_delta', index, delta }
}

export function blockStop(index: number): Record<string, unknown> {
  return { type: 'content_block_stop', index }
}

export function textBlock(index: number, ...parts: string[]): Record<string, unknown>[] {
  return [
    blockStart(index, { type: 'text', text: 'ignored start text', citations: null }),
    ...parts.map(text => blockDelta(index, { type: 'text_delta', text })),
    blockStop(index),
  ]
}

export function messageDelta(
  stopReason: string | null,
  usage: Usage = {},
  opts: { delta?: Record<string, unknown>; extra?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null, ...opts.delta },
    usage: { output_tokens: 42, ...usage },
    ...opts.extra,
  }
}

export function messageStop(): Record<string, unknown> {
  return { type: 'message_stop' }
}

/** message_start, one text block, end_turn, message_stop. */
export function textReply(text: string, opts: { usage?: Usage; deltaUsage?: Usage; stopReason?: string } = {}): Record<string, unknown>[] {
  return [
    messageStart({ usage: opts.usage }),
    ...textBlock(0, text),
    messageDelta(opts.stopReason ?? 'end_turn', opts.deltaUsage),
    messageStop(),
  ]
}

export function fallbackMessage(text: string, usage: Usage = {}): BetaMessage {
  return {
    id: 'msg_nonstreaming',
    type: 'message',
    role: 'assistant',
    model: COVER_MODEL,
    content: [{ type: 'text', text, citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 7,
      output_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: null,
      service_tier: null,
      ...usage,
    },
  } as unknown as BetaMessage
}

/** An SDK error as the SDK builds it; `retry-after-ms: 0` keeps a retry instant. */
export function apiError(status: number, message: string, headers: Record<string, string> = { 'retry-after-ms': '0' }): APIError {
  return APIError.generate(status, { type: 'error', error: { type: 'api_error', message } }, message, new Headers(headers))
}

// ---------------------------------------------------------------------------
// Driving queryModel.

export type Yielded = StreamEvent | AssistantMessage | SystemAPIErrorMessage

export function userTurn(text = 'hello'): Message[] {
  return [createUserMessage({ content: text })]
}

export const SYSTEM: SystemPrompt = asSystemPrompt(['You are the cover harness.'])

export function queryOptions(overrides: Partial<Options> = {}): Options {
  return {
    getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    model: COVER_MODEL,
    querySource: 'repl_main_thread',
    agents: [],
    mcpTools: [],
    ...overrides,
  }
}

export type Run = { yielded: Yielded[]; error: unknown }

/** Collect every yield; a throw is returned, not raised. `onYield` may abort. */
export async function drive(gen: AsyncGenerator<Yielded, void>, onYield?: (item: Yielded) => void): Promise<Run> {
  const yielded: Yielded[] = []
  try {
    for await (const item of gen) {
      yielded.push(item)
      onYield?.(item)
    }
    return { yielded, error: undefined }
  } catch (error) {
    return { yielded, error }
  }
}

export function assistants(run: Run): AssistantMessage[] {
  return run.yielded.filter((y): y is AssistantMessage => y.type === 'assistant')
}

export function streamEventTypes(run: Run): string[] {
  return run.yielded.flatMap(y => (y.type === 'stream_event' ? [String((y.event as { type: string }).type)] : []))
}

export function sentParams(i = 0): Record<string, unknown> {
  const call = createCalls[i]
  if (!call) throw new Error(`no request #${i} was sent (${createCalls.length} sent)`)
  return call.params
}

// ---------------------------------------------------------------------------
// Lifecycle.

/** Variables that change the request or the stream handling; cleared so the
 * developer's shell cannot steer a test. Tests set what they need. */
const CLEARED_ENV = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BETAS',
  'ANTHROPIC_CUSTOM_HEADERS',
  'API_TIMEOUT_MS',
  'CLAUDE_CODE_REMOTE',
  'CLAUDIN_USE_BEDROCK',
  'CLAUDIN_USE_VERTEX',
  'CLAUDIN_USE_FOUNDRY',
  'CLAUDIN_CACHE_KEEPALIVE',
  'CLAUDIN_CLIP_FRONTIER',
  'CLAUDIN_DEFERRED_TOOLS_DELTA',
  'CLAUDIN_DEFERRED_TOOLS_DISCOVERED_ONLY',
  'CLAUDIN_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDIN_DISABLE_FAST_MODE',
  'CLAUDIN_DISABLE_NONSTREAMING_FALLBACK',
  'CLAUDIN_DISABLE_THINKING',
  'CLAUDIN_DUMP_CACHE_ANNOTATIONS',
  'CLAUDIN_ENABLE_ADAPTIVE_THINKING',
  'CLAUDIN_ENABLE_STREAM_WATCHDOG',
  'CLAUDIN_MAIN_CACHE_TTL',
  'CLAUDIN_MAX_OUTPUT_TOKENS',
  'CLAUDIN_MAX_RETRIES',
  'CLAUDIN_STREAM_IDLE_TIMEOUT_MS',
  'CLAUDIN_STREAMING_RETRY',
  'CLAUDIN_THINKING_DISPLAY',
  'CLAUDIN_THINKING_ONLY_RETRY',
  'CLAUDIN_TEST_FIXTURES_ROOT',
  'ENABLE_PROMPT_CACHING_1H_BEDROCK',
  'ENABLE_TOOL_SEARCH',
  'FALLBACK_FOR_ALL_PRIMARY_MODELS',
  'IS_SANDBOX',
  'MAX_THINKING_TOKENS',
  'VCR_RECORD',
] as const

function putEnv(target: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in target)) delete process.env[key]
  }
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

let tempDir = ''

export function diagFile(): string {
  return join(tempDir, 'diag.jsonl')
}

/** The diagnostics events written since the last reset (logForDiagnosticsNoPII). */
export function diagEvents(): string[] {
  const file = diagFile()
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => (JSON.parse(line) as { event: string }).event)
}

export function harnessTempDir(): string {
  return tempDir
}

/**
 * Call once at the top level of each suite. Registers the hooks in THAT
 * file's scope, which is why this is a function and not module-scope code.
 */
export function useStreamingHarness(): void {
  const originalEnv: Record<string, string | undefined> = { ...process.env }
  let baselineEnv: Record<string, string | undefined> = {}
  let spy: { mockRestore: () => void } | undefined
  let savedProfiles: ReturnType<typeof getGlobalConfig>['providerProfiles']
  let savedActiveProfileId: string | undefined
  let savedClientDataCache: ReturnType<typeof getGlobalConfig>['clientDataCache']
  // Switching profiles rewrites the legacy OpenAI model-options cache, a key
  // resetGlobalConfigForTests() does not reset; left behind, a later suite's
  // OpenAI /model picker lists this harness's bedrock model.
  let savedOpenAIOptions: ReturnType<typeof getGlobalConfig>['openaiAdditionalModelOptionsCache']
  let savedOpenAIOptionsByProfile: ReturnType<typeof getGlobalConfig>['openaiAdditionalModelOptionsCacheByProfile']
  let savedModelStrings: ReturnType<typeof getModelStrings>
  let savedLastMainRequestId: string | undefined
  let savedLastCompletion: number | null = null
  const macroHost = globalThis as { MACRO?: Record<string, unknown> }
  let priorMacro: Record<string, unknown> | undefined
  // toolToAPISchema memoizes each tool's rendered schema for the process; a
  // description rendered under this suite's env must not outlive it.
  let savedToolSchemas: [string, unknown][] = []
  const restoreToolSchemas = (): void => {
    const cache = getToolSchemaCache() as Map<string, unknown>
    cache.clear()
    for (const [key, value] of savedToolSchemas) cache.set(key, value)
  }

  beforeAll(() => {
    // The bundle inlines MACRO; under bun test the attribution fingerprint
    // reads it off globalThis.
    priorMacro = macroHost.MACRO
    macroHost.MACRO ??= { VERSION: '99.0.0-cover', DISPLAY_VERSION: '0.0.0-cover' }
    tempDir = mkdtempSync(join(tmpdir(), 'claude-streaming-cover-'))
    for (const key of CLEARED_ENV) delete process.env[key]
    process.env.CLAUDIN_CONFIG_DIR = tempDir
    process.env.CLAUDIN_DIAGNOSTICS_FILE = diagFile()
    process.env.CLAUDIN_SIMPLE = '1'
    baselineEnv = { ...process.env }
    clearOAuthTokenCache()

    savedModelStrings = getModelStrings()
    const global = getGlobalConfig()
    savedProfiles = global.providerProfiles
    savedActiveProfileId = global.activeProviderProfileId
    savedClientDataCache = global.clientDataCache
    savedOpenAIOptions = global.openaiAdditionalModelOptionsCache
    savedOpenAIOptionsByProfile = global.openaiAdditionalModelOptionsCacheByProfile
    pinProvider('anthropic')

    savedLastMainRequestId = STATE.lastMainRequestId
    savedLastCompletion = STATE.lastApiCompletionTimestamp
    savedToolSchemas = [...getToolSchemaCache().entries()]

    spy = spyOn(clientCache, 'getCachedAnthropicClient').mockImplementation(async (_factory, params) => {
      clientRequests.push(params)
      return fakeClient
    })
  })

  afterEach(() => {
    scripts.length = 0
    createCalls.length = 0
    clientRequests.length = 0
    streamControllers.length = 0
    putEnv(baselineEnv)
    rmSync(diagFile(), { force: true })
    saveGlobalConfig(c => ({ ...c, clientDataCache: savedClientDataCache }))
    pinProvider('anthropic')
    clearBetaHeaderLatches()
    _resetKeepAliveForTesting()
    clearFastModeCooldown()
    clearProviderRateLimit()
    _resetAdoptedBetaRejectionsForTesting()
    STATE.lastApiCompletionTimestamp = savedLastCompletion
    restoreToolSchemas()
  })

  afterAll(() => {
    spy?.mockRestore()
    restoreToolSchemas()
    putEnv(originalEnv)
    clearOAuthTokenCache()
    saveGlobalConfig(c => ({
      ...c,
      providerProfiles: savedProfiles,
      activeProviderProfileId: savedActiveProfileId,
      clientDataCache: savedClientDataCache,
      openaiAdditionalModelOptionsCache: savedOpenAIOptions,
      openaiAdditionalModelOptionsCacheByProfile: savedOpenAIOptionsByProfile,
    }))
    invalidateActiveProviderCache()
    clearBetasCaches()
    if (savedModelStrings === null) resetModelStringsForTestingOnly()
    else setModelStrings(savedModelStrings)
    STATE.lastMainRequestId = savedLastMainRequestId
    STATE.lastApiCompletionTimestamp = savedLastCompletion
    resetCostState()
    resetCostStateOwnerForTesting()
    if (priorMacro === undefined) delete macroHost.MACRO
    else macroHost.MACRO = priorMacro
    rmSync(tempDir, { recursive: true, force: true })
  })
}

const PROFILES = {
  anthropic: { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: COVER_MODEL },
  bedrock: { provider: 'bedrock', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', model: COVER_MODEL },
  proxy: { provider: 'anthropic', baseUrl: 'https://llm-gateway.example.test', model: COVER_MODEL },
} as const

/** Pin the active provider through its config source, never by mocking the resolver. */
export function pinProvider(kind: keyof typeof PROFILES): void {
  const p = PROFILES[kind]
  saveGlobalConfig(c => ({
    ...c,
    providerProfiles: [{ id: `p-streaming-cover-${kind}`, name: `Streaming cover ${kind}`, ...p }],
    activeProviderProfileId: `p-streaming-cover-${kind}`,
  }))
  // The per-model beta lists are memoized for the process and depend on the
  // provider they were first computed under.
  clearBetasCaches()
  invalidateActiveProviderCache()
}
