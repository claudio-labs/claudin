// Cover for mappers.ts — the SDK <-> internal message converters the headless
// control loop (toInternalMessages), the bridge (toSDKMessages), the print
// stream (toSDKRateLimitInfo) and QueryEngine use. Written ahead of the
// slice-ownership round, which turns fromSDKCompactMetadata private: it is
// reached here only through toInternalMessages, never imported by name.
//
// Pins, per direction, which message types cross and which are dropped, the
// exact fields each side gets (session id, parent tool use, synthetic flags,
// the tool_use_result carry-over, the compact metadata in both spellings), how
// local command output becomes a synthetic assistant message (ANSI stripped,
// first stdout/stderr wrapper unwrapped, empty text → the no-content
// placeholder), the rate-limit field filter (present-but-falsy values kept),
// and the ExitPlanMode plan injection.
//
// Messages are built with the real factories. The plan is the one thing read
// from outside: `getPlan` is spied (restored after each test), so the repo's
// own plans directory is never read. Nothing in this module is unreachable
// under bun test.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { randomUUID, type UUID } from 'crypto'

import * as plans from 'src/agent/plans/plans.js'
import { SYNTHETIC_MODEL } from 'src/agent/messages/constants.js'
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createCommandInputMessage,
  createCompactBoundaryMessage,
  createSystemMessage,
  createUserMessage,
} from 'src/agent/messages/factories.js'
import {
  localCommandOutputToSDKAssistantMessage,
  toInternalMessages,
  toSDKCompactMetadata,
  toSDKMessages,
  toSDKRateLimitInfo,
} from 'src/agent/messages/mappers.js'
import { NO_CONTENT_MESSAGE } from 'src/agent/prompts/messages.js'
import type {
  SDKAssistantMessage,
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKRateLimitEvent,
  SDKUserMessage,
} from 'src/platform/entrypoints/agentSdkTypes.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import type { ClaudeAILimits } from 'src/providers/claudeAiLimits.js'
import type {
  AssistantMessage,
  CompactMetadata,
  Message,
  SystemCompactBoundaryMessage,
} from 'src/shared/types/message.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const HEAD = randomUUID()
const ANCHOR = randomUUID()
const TAIL = randomUUID()

let planSpy: ReturnType<typeof spyOn<typeof plans, 'getPlan'>>

beforeEach(() => {
  planSpy = spyOn(plans, 'getPlan').mockReturnValue(null)
})

afterEach(() => {
  planSpy.mockRestore()
})

function sdkAssistant(text: string, uuid: UUID = randomUUID()): SDKAssistantMessage {
  return {
    type: 'assistant',
    message: createAssistantMessage({ content: text }).message as unknown as SDKAssistantMessage['message'],
    parent_tool_use_id: null,
    uuid,
    session_id: 'remote-session',
  }
}

function sdkBoundary(meta: SDKCompactBoundaryMessage['compact_metadata'], uuid: UUID = randomUUID()): SDKCompactBoundaryMessage {
  return { type: 'system', subtype: 'compact_boundary', compact_metadata: meta, uuid, session_id: 'remote-session' }
}

function textOf(message: SDKMessage | undefined): string | undefined {
  if (message?.type !== 'assistant') return undefined
  const block = message.message.content[0]
  return block?.type === 'text' ? block.text : undefined
}

function toolUse(name: string, input: Record<string, unknown>): BetaContentBlock {
  return { type: 'tool_use', id: `toolu_${name}`, name, input } as BetaContentBlock
}

describe('toInternalMessages', () => {
  test('an SDK assistant message keeps its wire message object and uuid, with a fresh timestamp', () => {
    const before = Date.now()
    const sdk = sdkAssistant('hello')
    const [out, ...rest] = toInternalMessages([sdk])
    expect(rest).toEqual([])
    expect(out?.type).toBe('assistant')
    const assistant = out as AssistantMessage
    expect(assistant.message).toBe(sdk.message as unknown as AssistantMessage['message'])
    expect(assistant.uuid as string).toBe(sdk.uuid)
    expect(assistant.requestId).toBeUndefined()
    expect(Object.keys(assistant)).toEqual(['type', 'message', 'uuid', 'requestId', 'timestamp'])
    expect(assistant.timestamp).toMatch(ISO_RE)
    expect(Date.parse(assistant.timestamp)).toBeGreaterThanOrEqual(before - 1)
  })

  test('an SDK user message keeps uuid and timestamp, and isSynthetic becomes isMeta', () => {
    const uuid = randomUUID()
    const sdk: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: 'hi there' },
      parent_tool_use_id: null,
      uuid,
      timestamp: '2026-12-14T10:00:00.000Z',
      isSynthetic: true,
    }
    expect(toInternalMessages([sdk])).toEqual([
      {
        type: 'user',
        message: { role: 'user', content: 'hi there' },
        uuid,
        timestamp: '2026-12-14T10:00:00.000Z',
        isMeta: true,
      } as Message,
    ])
  })

  test('a user message without uuid or timestamp gets fresh ones and no meta flag', () => {
    const sdk: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: 'older emitter' },
      parent_tool_use_id: null,
    }
    const [out] = toInternalMessages([sdk])
    expect(out?.type).toBe('user')
    expect(out?.uuid).toMatch(UUID_RE)
    expect(out?.timestamp).toMatch(ISO_RE)
    expect((out as { isMeta?: boolean }).isMeta).toBeUndefined()
  })

  test('a compact boundary becomes the internal boundary, preserved segment renamed to camelCase', () => {
    const uuid = randomUUID()
    const [out, ...rest] = toInternalMessages([
      sdkBoundary(
        { trigger: 'auto', pre_tokens: 123_456, preserved_segment: { head_uuid: HEAD, anchor_uuid: ANCHOR, tail_uuid: TAIL } },
        uuid,
      ),
    ])
    expect(rest).toEqual([])
    expect(out).toEqual({
      type: 'system',
      content: 'Conversation compacted',
      level: 'info',
      subtype: 'compact_boundary',
      compactMetadata: {
        trigger: 'auto',
        preTokens: 123_456,
        preservedSegment: { headUuid: HEAD, anchorUuid: ANCHOR, tailUuid: TAIL },
      },
      uuid,
      timestamp: expect.stringMatching(ISO_RE),
    })
  })

  test('a boundary with no preserved segment has no preservedSegment key at all', () => {
    const [out] = toInternalMessages([sdkBoundary({ trigger: 'manual', pre_tokens: 0 })])
    const meta = (out as SystemCompactBoundaryMessage).compactMetadata
    expect(meta).toEqual({ trigger: 'manual', preTokens: 0 })
    expect('preservedSegment' in meta).toBe(false)
  })

  test('other system subtypes and every other SDK type are dropped, order kept for the rest', () => {
    const status = {
      type: 'system',
      subtype: 'status',
      status: null,
      uuid: randomUUID(),
      session_id: 'remote-session',
    } as unknown as SDKMessage
    const rateLimit: SDKRateLimitEvent = {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed' },
      uuid: randomUUID(),
      session_id: 'remote-session',
    }
    const first = sdkAssistant('first')
    const last = sdkAssistant('last')
    const out = toInternalMessages([status, first, rateLimit, last])
    expect(out.map(m => m.uuid as string)).toEqual([first.uuid, last.uuid])
    expect(toInternalMessages([])).toEqual([])
  })
})

describe('toSDKCompactMetadata', () => {
  test('renames to snake_case and drops the internal-only fields', () => {
    const meta: CompactMetadata = {
      trigger: 'auto',
      preTokens: 9_000,
      userContext: 'ctx',
      messagesSummarized: 12,
      preCompactDiscoveredTools: ['Mcp__x'],
      preservedSegment: { headUuid: HEAD, anchorUuid: ANCHOR, tailUuid: TAIL },
    }
    expect(toSDKCompactMetadata(meta)).toEqual({
      trigger: 'auto',
      pre_tokens: 9_000,
      preserved_segment: { head_uuid: HEAD, anchor_uuid: ANCHOR, tail_uuid: TAIL },
    })
  })

  test('no preserved segment means no preserved_segment key', () => {
    const out = toSDKCompactMetadata({ trigger: 'manual', preTokens: 5 })
    expect(out).toEqual({ trigger: 'manual', pre_tokens: 5 })
    expect('preserved_segment' in out).toBe(false)
  })

  test('round-trips through toInternalMessages', () => {
    const meta: CompactMetadata = {
      trigger: 'manual',
      preTokens: 77,
      preservedSegment: { headUuid: HEAD, anchorUuid: ANCHOR, tailUuid: TAIL },
    }
    const [out] = toInternalMessages([sdkBoundary(toSDKCompactMetadata(meta))])
    expect((out as SystemCompactBoundaryMessage).compactMetadata).toEqual(meta)
  })
})

describe('toSDKMessages', () => {
  test('an assistant message gets the session id, no parent, its uuid and error, and stop_details: null', () => {
    const message = createAssistantAPIErrorMessage({ content: 'Rate limited', error: 'rate_limit' })
    const [out, ...rest] = toSDKMessages([message])
    expect(rest).toEqual([])
    expect(out).toEqual({
      type: 'assistant',
      message: { ...message.message, stop_details: null } as unknown as SDKAssistantMessage['message'],
      session_id: getSessionId(),
      parent_tool_use_id: null,
      uuid: message.uuid,
      error: 'rate_limit',
    })
    expect(out?.type === 'assistant' && out.message).not.toBe(message.message)
  })

  test('a plain assistant message carries error: undefined', () => {
    const message = createAssistantMessage({ content: 'hi' })
    const [out] = toSDKMessages([message])
    expect(out && 'error' in out).toBe(true)
    expect((out as SDKAssistantMessage).error).toBeUndefined()
    expect(textOf(out)).toBe('hi')
  })

  test('ExitPlanMode gets the current plan injected into its input; the source block is not mutated', () => {
    planSpy.mockReturnValue('# The plan\n- step')
    const exit = toolUse('ExitPlanMode', { allowedPrompts: [] })
    const message = createAssistantMessage({ content: [{ type: 'text', text: 'done' } as BetaContentBlock, exit] })
    const [out] = toSDKMessages([message])
    const content = (out as SDKAssistantMessage).message.content
    expect(content[0]).toEqual({ type: 'text', text: 'done' } as never)
    expect(content[1]).toEqual({
      type: 'tool_use',
      id: 'toolu_ExitPlanMode',
      name: 'ExitPlanMode',
      input: { allowedPrompts: [], plan: '# The plan\n- step' },
    } as never)
    expect((exit as { input: unknown }).input).toEqual({ allowedPrompts: [] })
    expect(planSpy).toHaveBeenCalledTimes(1)
  })

  test('ExitPlanMode with no plan on disk is passed through untouched', () => {
    const exit = toolUse('ExitPlanMode', { allowedPrompts: [] })
    const [out] = toSDKMessages([createAssistantMessage({ content: [exit] })])
    expect((out as SDKAssistantMessage).message.content[0]).toBe(exit as never)
    expect(planSpy).toHaveBeenCalledTimes(1)
  })

  test('other tool_use blocks never read the plan', () => {
    planSpy.mockReturnValue('a plan that must not leak')
    const edit = toolUse('Edit', { file_path: '/x' })
    const [out] = toSDKMessages([createAssistantMessage({ content: [edit] })])
    expect((out as SDKAssistantMessage).message.content[0]).toBe(edit as never)
    expect(planSpy).not.toHaveBeenCalled()
  })

  test('an assistant message whose content is not an array is passed through as is', () => {
    const message = createAssistantMessage({ content: 'x' })
    const odd = { ...message, message: { ...message.message, content: 'raw string' } } as unknown as AssistantMessage
    const [out] = toSDKMessages([odd])
    expect((out as SDKAssistantMessage).message).toEqual({
      ...odd.message,
      stop_details: null,
    } as unknown as SDKAssistantMessage['message'])
  })

  test('a user message gets the session id and its timestamp, with no synthetic flag by default', () => {
    const message = createUserMessage({ content: 'question', timestamp: '2026-12-14T11:00:00.000Z' })
    const [out] = toSDKMessages([message])
    expect(out).toEqual({
      type: 'user',
      message: { role: 'user', content: 'question' },
      session_id: getSessionId(),
      parent_tool_use_id: null,
      uuid: message.uuid,
      timestamp: '2026-12-14T11:00:00.000Z',
      isSynthetic: undefined,
    })
    expect(out && 'tool_use_result' in out).toBe(false)
  })

  test('isMeta or transcript-only both mark the user message synthetic', () => {
    const meta = createUserMessage({ content: 'meta', isMeta: true })
    const transcript = createUserMessage({ content: 'transcript', isVisibleInTranscriptOnly: true })
    const out = toSDKMessages([meta, transcript]) as SDKUserMessage[]
    expect(out.map(m => m.isSynthetic)).toEqual([true, true])
  })

  test('a tool result carries the structured output as tool_use_result, falsy values included', () => {
    const withOutput = createUserMessage({ content: 'r', toolUseResult: { file_uuid: 'f1' } })
    const withZero = createUserMessage({ content: 'r', toolUseResult: 0 })
    const out = toSDKMessages([withOutput, withZero]) as SDKUserMessage[]
    expect(out[0]?.tool_use_result).toEqual({ file_uuid: 'f1' })
    expect(out[1] && 'tool_use_result' in out[1]).toBe(true)
    expect(out[1]?.tool_use_result).toBe(0)
  })

  test('a compact boundary becomes the SDK boundary with snake_case metadata', () => {
    const boundary = createCompactBoundaryMessage('auto', 50_000, undefined, 'user ctx', 30)
    const [out] = toSDKMessages([boundary])
    expect(out).toEqual({
      type: 'system',
      subtype: 'compact_boundary',
      session_id: getSessionId(),
      uuid: boundary.uuid,
      compact_metadata: { trigger: 'auto', pre_tokens: 50_000 },
    })
  })

  test('a compact boundary with no metadata is dropped', () => {
    const boundary = createCompactBoundaryMessage('manual', 1)
    const bare = { ...boundary, compactMetadata: undefined } as unknown as Message
    expect(toSDKMessages([bare])).toEqual([])
  })

  test('local command OUTPUT (stdout or stderr) becomes a synthetic assistant message', () => {
    const stdout = createCommandInputMessage('<local-command-stdout>Total: $1.23</local-command-stdout>')
    const stderr = createCommandInputMessage('<local-command-stderr>command failed</local-command-stderr>')
    const out = toSDKMessages([stdout, stderr])
    expect(out.map(m => m.type)).toEqual(['assistant', 'assistant'])
    expect(out.map(m => m.uuid)).toEqual([stdout.uuid, stderr.uuid])
    expect(out.map(textOf)).toEqual(['Total: $1.23', 'command failed'])
  })

  test('local command INPUT metadata, and output tags on another system subtype, are dropped', () => {
    const input = createCommandInputMessage('<command-name>/cost</command-name>\n<command-args></command-args>')
    const informational = createSystemMessage('<local-command-stdout>not a command</local-command-stdout>', 'info')
    expect(toSDKMessages([input, informational])).toEqual([])
  })

  test('attachment and progress messages are dropped', () => {
    const attachment = { type: 'attachment', uuid: randomUUID(), timestamp: '', attachment: {} } as unknown as Message
    const progress = {
      type: 'progress',
      uuid: randomUUID(),
      timestamp: '',
      data: {},
      toolUseID: 't',
      parentToolUseID: 'p',
    } as unknown as Message
    const user = createUserMessage({ content: 'kept' })
    expect(toSDKMessages([attachment, user, progress]).map(m => m.uuid)).toEqual([user.uuid])
  })
})

describe('localCommandOutputToSDKAssistantMessage', () => {
  test('strips ANSI, unwraps the stdout tag and trims, into a complete synthetic assistant message', () => {
    const uuid = randomUUID()
    const out = localCommandOutputToSDKAssistantMessage(
      '<local-command-stdout>\n  \x1b[2mTotal cost: $0.01\x1b[22m\n</local-command-stdout>  ',
      uuid,
    )
    expect(out).toEqual({
      type: 'assistant',
      message: expect.objectContaining({
        type: 'message',
        role: 'assistant',
        model: SYNTHETIC_MODEL,
        stop_reason: 'stop_sequence',
        stop_details: null,
        content: [{ type: 'text', text: 'Total cost: $0.01' }],
      }),
      parent_tool_use_id: null,
      session_id: getSessionId(),
      uuid,
    })
    expect(out.message.id).toMatch(UUID_RE)
    expect(out.message.usage).toEqual(expect.objectContaining({ input_tokens: 0, output_tokens: 0 }))
    expect('error' in out).toBe(false)
  })

  test('unwraps a stderr tag, and both tags when both are present', () => {
    const uuid = randomUUID()
    expect(textOf(localCommandOutputToSDKAssistantMessage('<local-command-stderr>oops</local-command-stderr>', uuid))).toBe(
      'oops',
    )
    expect(
      textOf(
        localCommandOutputToSDKAssistantMessage(
          '<local-command-stdout>out</local-command-stdout>\n<local-command-stderr>err</local-command-stderr>',
          uuid,
        ),
      ),
    ).toBe('out\nerr')
  })

  test('only the FIRST stdout wrapper is unwrapped; a multi-line body is kept whole', () => {
    const uuid = randomUUID()
    expect(
      textOf(
        localCommandOutputToSDKAssistantMessage(
          '<local-command-stdout>a\nb</local-command-stdout><local-command-stdout>c</local-command-stdout>',
          uuid,
        ),
      ),
    ).toBe('a\nb<local-command-stdout>c</local-command-stdout>')
  })

  test('output that is empty once unwrapped becomes the no-content placeholder', () => {
    const uuid = randomUUID()
    expect(textOf(localCommandOutputToSDKAssistantMessage('<local-command-stdout>  \x1b[0m </local-command-stdout>', uuid))).toBe(
      NO_CONTENT_MESSAGE,
    )
  })

  test('text with no wrapper at all passes through, trimmed', () => {
    expect(textOf(localCommandOutputToSDKAssistantMessage('  plain  ', randomUUID()))).toBe('plain')
  })
})

describe('toSDKRateLimitInfo', () => {
  test('no limits, no info', () => {
    expect(toSDKRateLimitInfo(undefined)).toBeUndefined()
  })

  test('only the status when nothing else is set; the fallback flag never crosses', () => {
    const limits: ClaudeAILimits = { status: 'allowed', unifiedRateLimitFallbackAvailable: true }
    const out = toSDKRateLimitInfo(limits)
    expect(out).toEqual({ status: 'allowed' })
    expect(Object.keys(out ?? {})).toEqual(['status'])
  })

  test('every SDK field is copied when set', () => {
    const limits: ClaudeAILimits = {
      status: 'allowed_warning',
      unifiedRateLimitFallbackAvailable: false,
      resetsAt: 1_765_000_000,
      rateLimitType: 'seven_day_opus',
      utilization: 0.92,
      overageStatus: 'rejected',
      overageResetsAt: 1_766_000_000,
      overageDisabledReason: 'out_of_credits',
      isUsingOverage: true,
      surpassedThreshold: 0.9,
    }
    expect(toSDKRateLimitInfo(limits)).toEqual({
      status: 'allowed_warning',
      resetsAt: 1_765_000_000,
      rateLimitType: 'seven_day_opus',
      utilization: 0.92,
      overageStatus: 'rejected',
      overageResetsAt: 1_766_000_000,
      overageDisabledReason: 'out_of_credits',
      isUsingOverage: true,
      surpassedThreshold: 0.9,
    })
  })

  test('a field that is set but falsy (0, false) is still copied', () => {
    const limits: ClaudeAILimits = {
      status: 'rejected',
      unifiedRateLimitFallbackAvailable: false,
      resetsAt: 0,
      utilization: 0,
      overageResetsAt: 0,
      isUsingOverage: false,
      surpassedThreshold: 0,
    }
    expect(toSDKRateLimitInfo(limits)).toEqual({
      status: 'rejected',
      resetsAt: 0,
      utilization: 0,
      overageResetsAt: 0,
      isUsingOverage: false,
      surpassedThreshold: 0,
    })
  })
})
