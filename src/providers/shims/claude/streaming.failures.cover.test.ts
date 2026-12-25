// Cover for claude/streaming.ts's failure paths, the sibling of
// streaming.cover.test.ts (which has the header on why these suites exist).
// Pins, through queryModel alone:
//   - withRetry's notices passing through, an error that cannot be retried
//     becoming an assistant API-error message, and the model-fallback signal
//     escaping to the caller;
//   - a stream that dies mid-way, or ends without a reply (no message_start,
//     no completed block, thinking only, a malformed event): one more
//     streaming request, then the non-streaming fallback, and the two
//     switches that skip them;
//   - a 404 at stream creation going straight to the non-streaming fallback,
//     and what happens when that fallback fails too;
//   - the idle watchdog (CLAUDIN_STREAM_IDLE_TIMEOUT_MS is lowered to tens of
//     ms, so the timers fire for real), and its off switch;
//   - user aborts versus the SDK's own timeout abort.
//
// Diagnostics events (logForDiagnosticsNoPII, a real local sink pointed at a
// temp file) are read only where nothing else can see a decision: the idle
// warning and which way the stream loop exited after the watchdog fired.
//
// Not reachable here: the stall accounting (a 30 s gap between two chunks,
// logged and never acted on), and the `typeof input !== "string"` guard,
// which no stream can reach because content_block_start always seeds "".
import { describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import { getTotalCostUSD } from 'src/platform/bootstrap/state.js'
import { queryModel } from 'src/providers/shims/claude/streaming.js'
import { calculateUSDCost } from 'src/providers/usage/modelCost.js'
import { FallbackTriggeredError } from 'src/providers/transport/withRetry.js'
import { _isArmedForTesting } from 'src/agent/cache/anthropic/keepAlive.js'
import type { ThinkingConfig } from 'src/agent/context/thinking.js'
import * as sessionActivity from 'src/sessions/sessionActivity.js'
import {
  COVER_MODEL,
  SYSTEM,
  apiError,
  assistants,
  blockDelta,
  blockStart,
  blockStop,
  createCalls,
  diagEvents,
  drive,
  fallbackMessage,
  messageDelta,
  messageStart,
  messageStop,
  queryOptions,
  script,
  streamOf,
  textBlock,
  textReply,
  useStreamingHarness,
  userTurn,
  type Run,
  type Yielded,
} from 'src/providers/shims/claude/__testutils__/fakeAnthropicStream.js'
import type { Options } from 'src/providers/shims/claude/types.js'

useStreamingHarness()

const DISABLED: ThinkingConfig = { type: 'disabled' }
const TIMED_OUT_RE = /Request timed out/
const BAD_REQUEST_RE = /bad request body/
const FALLBACK_MODEL = 'claude-sonnet-4-6'

type Harnessed = Run & { fallbacks: number }

function run(
  options: Partial<Options> = {},
  extra: { signal?: AbortSignal; onYield?: (item: Yielded) => void } = {},
): Promise<Harnessed> {
  const counter = { fallbacks: 0 }
  const { onStreamingFallback } = options
  return drive(
    queryModel(
      userTurn(),
      SYSTEM,
      DISABLED,
      [],
      extra.signal ?? new AbortController().signal,
      queryOptions({
        ...options,
        onStreamingFallback: () => {
          counter.fallbacks++
          onStreamingFallback?.()
        },
      }),
    ),
    extra.onYield,
  ).then(r => ({ ...r, fallbacks: counter.fallbacks }))
}

function texts(r: Run): string[] {
  return assistants(r).map(m => {
    const block = m.message.content[0]
    return block?.type === 'text' ? block.text : `<${block?.type}>`
  })
}

/** Which requests went out streaming (`stream: true`) and which did not. */
function shapes(): ('stream' | 'plain')[] {
  return createCalls.map(c => (c.params.stream === true ? 'stream' : 'plain'))
}

const overloaded = () => apiError(529, 'Overloaded')
const dropped = () => new TypeError('terminated')

describe('errors from the request itself', () => {
  test('a retryable error is surfaced as a system notice, then the retry streams', async () => {
    script({ kind: 'reject', error: apiError(500, 'upstream hiccup') }, streamOf(textReply('after retry')))
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(r.yielded[0]).toMatchObject({ type: 'system', subtype: 'api_error', retryAttempt: 1 })
    expect(texts(r)).toEqual(['after retry'])
    expect(shapes()).toEqual(['stream', 'stream'])
  })

  test('an error that cannot be retried becomes an assistant API-error message, not a throw', async () => {
    script({ kind: 'reject', error: apiError(400, 'bad request body') })
    const r = await run()
    expect(r.error).toBeUndefined()
    const [msg] = assistants(r)
    expect(msg!.isApiErrorMessage).toBe(true)
    expect(texts(r)[0]).toMatch(BAD_REQUEST_RE)
    expect(r.fallbacks).toBe(0)
  })

  test('three 529s with a fallback model escape as FallbackTriggeredError for query.ts', async () => {
    script({ kind: 'reject', error: overloaded() }, { kind: 'reject', error: overloaded() }, { kind: 'reject', error: overloaded() })
    const r = await run({ fallbackModel: FALLBACK_MODEL })
    expect(r.error).toBeInstanceOf(FallbackTriggeredError)
    expect(createCalls).toHaveLength(3)
  })

  test('an already-aborted signal sends nothing and yields nothing', async () => {
    const ac = new AbortController()
    ac.abort()
    script(streamOf(textReply('never')))
    const r = await run({}, { signal: ac.signal })
    expect(r.error).toBeUndefined()
    expect(r.yielded).toEqual([])
    expect(createCalls).toHaveLength(0)
  })

  test('a request that fails before its stream exists stops no session activity', async () => {
    // The activity count is shared by every request in flight: stopping one
    // this request never started would end another's.
    const start = spyOn(sessionActivity, 'startSessionActivity')
    const stop = spyOn(sessionActivity, 'stopSessionActivity')
    try {
      script({ kind: 'reject', error: apiError(400, 'bad request body') }, streamOf(textReply('streamed')))
      await run()
      expect(start).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
      // One that streams stops the one it started.
      await run()
      expect(start).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(1)
    } finally {
      start.mockRestore()
      stop.mockRestore()
    }
  })
})

describe('a 404 when the stream is created', () => {
  test('falls back to one non-streaming request and yields its message', async () => {
    script({ kind: 'reject', error: apiError(404, 'Not Found') }, { kind: 'message', message: fallbackMessage('from the plain endpoint') })
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(texts(r)).toEqual(['from the plain endpoint'])
    expect(assistants(r)[0]!.requestId).toBeUndefined()
    expect(shapes()).toEqual(['stream', 'plain'])
    expect(r.fallbacks).toBe(1)
  })

  test('not when the 404 says the model does not exist', async () => {
    script({ kind: 'reject', error: apiError(404, 'no such model [openai_category=model_not_found]') })
    const r = await run()
    expect(shapes()).toEqual(['stream'])
    expect(assistants(r)[0]!.isApiErrorMessage).toBe(true)
    expect(r.fallbacks).toBe(0)
  })

  test('a fallback that fails too yields the fallback error', async () => {
    script({ kind: 'reject', error: apiError(404, 'Not Found') }, { kind: 'reject', error: apiError(400, 'bad request body') })
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(shapes()).toEqual(['stream', 'plain'])
    expect(assistants(r)).toHaveLength(1)
    expect(assistants(r)[0]!.isApiErrorMessage).toBe(true)
    expect(texts(r)[0]).toMatch(BAD_REQUEST_RE)
  })

  test('a fallback the user aborts yields nothing', async () => {
    const ac = new AbortController()
    script({ kind: 'reject', error: apiError(404, 'Not Found') }, { kind: 'message', message: fallbackMessage('never') })
    const r = await run({ onStreamingFallback: () => ac.abort() }, { signal: ac.signal })
    expect(r.error).toBeUndefined()
    expect(r.yielded).toEqual([])
    expect(shapes()).toEqual(['stream'])
  })

  test('a fallback that hits the 529 budget still escapes as FallbackTriggeredError', async () => {
    script(
      { kind: 'reject', error: apiError(404, 'Not Found') },
      { kind: 'reject', error: overloaded() },
      { kind: 'reject', error: overloaded() },
      { kind: 'reject', error: overloaded() },
    )
    const r = await run({ fallbackModel: FALLBACK_MODEL })
    expect(r.error).toBeInstanceOf(FallbackTriggeredError)
    expect(shapes()).toEqual(['stream', 'plain', 'plain', 'plain'])
  })
})

describe('a stream that fails after the headers', () => {
  test('is retried once in streaming mode; blocks it already yielded are yielded again', async () => {
    script(
      streamOf([messageStart(), ...textBlock(0, 'partial')], { failWith: dropped() }),
      streamOf(textReply('whole')),
    )
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(texts(r)).toEqual(['partial', 'whole'])
    expect(shapes()).toEqual(['stream', 'stream'])
    expect(r.fallbacks).toBe(1)
    expect(diagEvents()).toContain('cli_streaming_midstream_retry_started')
  })

  test('a second failure goes to the non-streaming fallback, which is billed once', async () => {
    const before = getTotalCostUSD()
    const plain = fallbackMessage('plain answer', { input_tokens: 2000, output_tokens: 300 })
    script(
      streamOf([messageStart()], { failWith: dropped() }),
      streamOf([messageStart()], { failWith: dropped() }),
      { kind: 'message', message: plain },
    )
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(texts(r)).toEqual(['plain answer'])
    expect(shapes()).toEqual(['stream', 'stream', 'plain'])
    expect(r.fallbacks).toBe(2)
    expect(diagEvents()).toContain('cli_nonstreaming_fallback_started')
    expect(getTotalCostUSD() - before).toBeCloseTo(calculateUSDCost(COVER_MODEL, plain.usage as never), 10)
  })

  test('CLAUDIN_STREAMING_RETRY=0 skips the streaming retry', async () => {
    process.env.CLAUDIN_STREAMING_RETRY = '0'
    script(streamOf([messageStart()], { failWith: dropped() }), { kind: 'message', message: fallbackMessage('plain') })
    const r = await run()
    expect(texts(r)).toEqual(['plain'])
    expect(shapes()).toEqual(['stream', 'plain'])
  })

  test('CLAUDIN_DISABLE_NONSTREAMING_FALLBACK=1 skips both and reports the error', async () => {
    process.env.CLAUDIN_DISABLE_NONSTREAMING_FALLBACK = '1'
    script(streamOf([messageStart()], { failWith: dropped() }), streamOf(textReply('never')))
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(shapes()).toEqual(['stream'])
    expect(r.fallbacks).toBe(0)
    expect(assistants(r)).toHaveLength(1)
    expect(assistants(r)[0]!.isApiErrorMessage).toBe(true)
  })

  test('a 529 in the stream counts toward the fallback request\'s 529 budget', async () => {
    process.env.CLAUDIN_STREAMING_RETRY = '0'
    const overloadedEvent = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
    script(
      streamOf([messageStart()], { errorEvent: overloadedEvent }),
      { kind: 'reject', error: overloaded() },
      { kind: 'reject', error: overloaded() },
      { kind: 'message', message: fallbackMessage('never') },
    )
    const r = await run({ fallbackModel: FALLBACK_MODEL })
    expect(r.error).toBeInstanceOf(FallbackTriggeredError)
    expect(shapes()).toEqual(['stream', 'plain', 'plain'])
  })

  test('any other mid-stream error does not: two 529s are retried through', async () => {
    process.env.CLAUDIN_STREAMING_RETRY = '0'
    script(
      streamOf([messageStart()], { failWith: dropped() }),
      { kind: 'reject', error: overloaded() },
      { kind: 'reject', error: overloaded() },
      { kind: 'message', message: fallbackMessage('third time') },
    )
    const r = await run({ fallbackModel: FALLBACK_MODEL })
    expect(r.error).toBeUndefined()
    expect(texts(r)).toEqual(['third time'])
    expect(shapes()).toEqual(['stream', 'plain', 'plain', 'plain'])
  })
})

describe('a stream that ends without a reply', () => {
  test('no message_start at all is retried', async () => {
    script(streamOf([]), streamOf(textReply('second')))
    const r = await run()
    expect(texts(r)).toEqual(['second'])
    expect(shapes()).toEqual(['stream', 'stream'])
  })

  test('message_start and then nothing is retried', async () => {
    script(streamOf([messageStart()]), streamOf(textReply('second')))
    const r = await run()
    expect(texts(r)).toEqual(['second'])
    expect(shapes()).toEqual(['stream', 'stream'])
  })

  test('a stop_reason with no blocks is a legitimate empty reply', async () => {
    script(streamOf([messageStart(), messageDelta('end_turn'), messageStop()]), streamOf(textReply('never')))
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(assistants(r)).toEqual([])
    expect(shapes()).toEqual(['stream'])
  })

  const thinkingOnly = () =>
    streamOf([
      messageStart(),
      blockStart(0, { type: 'thinking', thinking: '', signature: '' }),
      blockDelta(0, { type: 'thinking_delta', thinking: 'only thoughts' }),
      blockStop(0),
      messageDelta('end_turn'),
      messageStop(),
    ])

  test('a reply that only thought and ended the turn is retried', async () => {
    script(thinkingOnly(), streamOf(textReply('spoke')))
    const r = await run()
    expect(texts(r)).toEqual(['<thinking>', 'spoke'])
    expect(shapes()).toEqual(['stream', 'stream'])
  })

  test('CLAUDIN_THINKING_ONLY_RETRY=0 accepts it', async () => {
    process.env.CLAUDIN_THINKING_ONLY_RETRY = '0'
    script(thinkingOnly(), streamOf(textReply('never')))
    const r = await run()
    expect(texts(r)).toEqual(['<thinking>'])
    expect(shapes()).toEqual(['stream'])
  })
})

describe('a malformed stream is a stream failure, retried once', () => {
  const malformed: [string, Record<string, unknown>[]][] = [
    ['a delta for a block that never started', [messageStart(), blockDelta(3, { type: 'text_delta', text: 'x' })]],
    ['input_json_delta on a text block', [messageStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'input_json_delta', partial_json: '{}' })]],
    ['text_delta on a tool_use block', [messageStart(), blockStart(0, { type: 'tool_use', id: 't', name: 'Read', input: {} }), blockDelta(0, { type: 'text_delta', text: 'x' })]],
    ['signature_delta on a text block', [messageStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'signature_delta', signature: 's' })]],
    ['thinking_delta on a text block', [messageStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'thinking_delta', thinking: 't' })]],
    ['a stop for a block that never started', [messageStart(), blockStop(2)]],
    ['a block that stops before message_start', [blockStart(0, { type: 'text', text: '' }), blockStop(0)]],
  ]

  test.each(malformed)('%s', async (_name, events) => {
    script(streamOf([...events, messageDelta('end_turn'), messageStop()]), streamOf(textReply('recovered')))
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(texts(r)).toEqual(['recovered'])
    expect(shapes()).toEqual(['stream', 'stream'])
  })
})

describe('the stream idle watchdog', () => {
  test('a stream that goes silent is aborted and retried in streaming mode', async () => {
    process.env.CLAUDIN_STREAM_IDLE_TIMEOUT_MS = '60'
    script(streamOf([messageStart()], { hang: true }), streamOf(textReply('after the watchdog')))
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(texts(r)).toEqual(['after the watchdog'])
    expect(shapes()).toEqual(['stream', 'stream'])
    expect(r.fallbacks).toBe(1)
    const events = diagEvents()
    expect(events).toContain('cli_streaming_idle_warning')
    expect(events).toContain('cli_streaming_idle_timeout')
    expect(events).toContain('cli_stream_loop_exited_after_watchdog_clean')
    expect(events).not.toContain('cli_stream_loop_exited_after_watchdog_error')
  })

  test('when the aborted body throws instead of ending, the loop still recovers', async () => {
    process.env.CLAUDIN_STREAM_IDLE_TIMEOUT_MS = '60'
    script(streamOf([messageStart()], { hang: true, abortError: new TypeError('fetch failed') }), streamOf(textReply('recovered')))
    const r = await run()
    expect(texts(r)).toEqual(['recovered'])
    expect(shapes()).toEqual(['stream', 'stream'])
    const events = diagEvents()
    expect(events).toContain('cli_stream_loop_exited_after_watchdog_error')
    expect(events).not.toContain('cli_stream_loop_exited_after_watchdog_clean')
  })

  test('a slow first byte past half the timeout only warns', async () => {
    process.env.CLAUDIN_STREAM_IDLE_TIMEOUT_MS = '300'
    script(streamOf(textReply('slow but alive'), { delayBeforeMs: 200 }))
    const r = await run()
    expect(texts(r)).toEqual(['slow but alive'])
    expect(shapes()).toEqual(['stream'])
    expect(diagEvents()).toContain('cli_streaming_idle_warning')
    expect(diagEvents()).not.toContain('cli_streaming_idle_timeout')
  })

  test('CLAUDIN_ENABLE_STREAM_WATCHDOG=0 lets a stream idle past the timeout', async () => {
    process.env.CLAUDIN_STREAM_IDLE_TIMEOUT_MS = '40'
    process.env.CLAUDIN_ENABLE_STREAM_WATCHDOG = '0'
    script(streamOf(textReply('patient'), { delayBeforeMs: 150 }), streamOf(textReply('never')))
    const r = await run()
    expect(texts(r)).toEqual(['patient'])
    expect(shapes()).toEqual(['stream'])
    expect(diagEvents()).not.toContain('cli_streaming_idle_warning')
  })
})

describe('aborts', () => {
  test('the user aborting mid-stream ends the turn quietly, with no retry request and no keep-alive', async () => {
    const ac = new AbortController()
    script(streamOf([messageStart()], { hang: true }), streamOf(textReply('never')))
    const r = await run({ querySource: 'agent:custom', agentId: 'agent-aborted' as never }, { signal: ac.signal, onYield: () => ac.abort() })
    expect(r.error).toBeUndefined()
    expect(assistants(r)).toEqual([])
    expect(shapes()).toEqual(['stream'])
    expect(_isArmedForTesting('agent-aborted')).toBe(false)
    // The aborted body ends the stream cleanly with no block, which reads as
    // an incomplete stream; still the user's abort, so no fallback starts.
    expect(r.fallbacks).toBe(0)
    expect(diagEvents()).not.toContain('cli_nonstreaming_fallback_started')
  })

  test('with the fallback switched off, the user aborting mid-stream is no API error either', async () => {
    process.env.CLAUDIN_DISABLE_NONSTREAMING_FALLBACK = '1'
    const ac = new AbortController()
    script(streamOf([messageStart()], { hang: true }), streamOf(textReply('never')))
    const r = await run({}, { signal: ac.signal, onYield: () => ac.abort() })
    expect(r.error).toBeUndefined()
    expect(assistants(r)).toEqual([])
    expect(shapes()).toEqual(['stream'])
  })

  test('an SDK abort the user did not ask for is a timeout and is reported', async () => {
    script(streamOf([messageStart()], { failWith: new APIUserAbortError() }), streamOf(textReply('never')))
    const r = await run()
    expect(r.error).toBeUndefined()
    expect(shapes()).toEqual(['stream'])
    expect(r.fallbacks).toBe(0)
    const [msg] = assistants(r)
    expect(msg!.isApiErrorMessage).toBe(true)
    expect(texts(r)[0]).toMatch(TIMED_OUT_RE)
  })

  test('an SDK abort while the user aborted is silent and starts no fallback', async () => {
    const ac = new AbortController()
    script(streamOf([messageStart()], { hang: true, abortError: new APIUserAbortError() }), streamOf(textReply('never')))
    const r = await run({}, { signal: ac.signal, onYield: () => ac.abort() })
    expect(r.error).toBeUndefined()
    expect(assistants(r)).toEqual([])
    expect(shapes()).toEqual(['stream'])
    expect(r.fallbacks).toBe(0)
  })
})

// The break detector compares a render with the last ANSWERED request
// (promptCacheBreakDetection.ts), and only checkResponseForCacheBreak moves
// that baseline. A request the non-streaming fallback answered was answered
// too, or its change is named again on the next request (review of
// 2026-12-19). The detector is feature('PROMPT_CACHE_BREAK_DETECTION'),
// false under bun test, so the wiring is pinned on the source.
describe('the break detector is told whose account a request goes out on (text)', () => {
  test('the profile the request resolved is in the snapshot', () => {
    const src = readFileSync(join(import.meta.dir, 'streaming.ts'), 'utf8')
    const snapshot = src.slice(src.indexOf('recordPromptState({'), src.indexOf('const startIncludingRetries'))
    expect(snapshot).toContain('profileId: requestProfileId,')
  })
})

describe('the break detector hears a fallback’s answer (text)', () => {
  test('the fallback’s usage goes to checkResponseForCacheBreak after its cost is counted', () => {
    const src = readFileSync(join(import.meta.dir, 'streaming.ts'), 'utf8')
    const fallback = src.slice(src.indexOf('if (fallbackMessage) {'), src.indexOf('// Precompute log scalars'))
    expect(fallback).toContain('void checkResponseForCacheBreak(')
    expect(fallback).toContain('usage.cache_read_input_tokens')
    // Under the detector's own flag, as every other call site: a call no
    // build ever reaches would still read as present above.
    expect(fallback).toMatch(/if \(feature\("PROMPT_CACHE_BREAK_DETECTION"\)\) \{\s*void checkResponseForCacheBreak\(/)
  })
})
