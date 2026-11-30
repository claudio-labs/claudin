/**
 * A Gemini `streamGenerateContent?alt=sse` stream → Anthropic stream events,
 * and the non-streaming `generateContent` body → an Anthropic message.
 *
 * Each SSE event is a whole GenerateContentResponse (`data:` lines only, no
 * `event:` field). Parts map one to one:
 * - `thought: true` text → a thinking block; a `thoughtSignature` on a thought
 *   part, or on the text part that closes it, becomes the block's signature.
 * - text → a text block.
 * - `functionCall` → a complete tool_use (Gemini sends the arguments whole),
 *   with the part's `thoughtSignature` as `signature`, which the next request
 *   replays (request.ts).
 *
 * Usage maps to the Anthropic shape: `promptTokenCount` includes the cached
 * tokens, and Gemini bills thought tokens as output, so output is
 * `candidatesTokenCount + thoughtsTokenCount`.
 *
 * A reply that is no reply is an error here, so streaming.ts retries it the
 * way gemini-cli does (InvalidStreamError): nothing in it and MALFORMED_
 * FUNCTION_CALL, UNEXPECTED_TOOL_CALL or OTHER; nothing in it, or only
 * thoughts, and STOP (NO_RESPONSE_TEXT, THINKING_ONLY_RESPONSE — these two
 * also get gemini-cli's retry nudge, retryNudge.ts); a stream that ends with
 * no finishReason (NO_FINISH_REASON); an `error` event inside the stream. An
 * empty STOP that answers a StructuredOutput call is the answer, as in
 * streamEnd.ts, and CLAUDIN_THINKING_ONLY_RETRY=0 accepts a reply that only
 * thought. As in gemini-cli, a request that answers tool results takes an
 * empty reply, or one with no finishReason, as the reply
 * (isOriginalFunctionResponse), and so does a stream that delivered a call
 * before it ended; a reply that only thought is retried either way.
 */
import { APIError } from '@anthropic-ai/sdk'
import { buildAnthropicUsageFromRawUsage } from 'src/providers/cache/cacheMetrics.js'
import type { AnthropicStreamEvent } from 'src/providers/shims/codexShim.js'
import {
  clearEmptyReply,
  retryEmptyReply,
  type EmptyReplyKind,
} from 'src/providers/shims/gemini/retryNudge.js'
import { makeMessageId } from 'src/providers/shims/openaiShim/helpers.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'

type Json = Record<string, any>

/** What the converters know about the request they answer. */
export type GeminiReplyContext = {
  /** The request's retry key, under which retryNudge.ts keeps its nudge and attempts. */
  requestKey?: string
  /** The request ends with the result of a StructuredOutput call. */
  answersStructuredOutput?: boolean
  /** The request ends with tool results. */
  answersToolResult?: boolean
}

const REFUSAL_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
])
const RETRYABLE_EMPTY_REASONS: ReadonlySet<string> = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'OTHER',
])
// The finish reasons of a reply that ended on its own, where nothing to read
// means the model gave no answer.
const ANSWER_STOP_REASONS: ReadonlySet<string> = new Set(['STOP', 'FINISH_REASON_UNSPECIFIED'])

function geminiStopReason(
  finishReason: string | undefined,
  sawToolUse: boolean,
): 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' {
  if (sawToolUse) return 'tool_use'
  if (finishReason === 'MAX_TOKENS') return 'max_tokens'
  if (finishReason && REFUSAL_REASONS.has(finishReason)) return 'refusal'
  return 'end_turn'
}

function geminiUsage(usageMetadata: Json | undefined): ReturnType<typeof buildAnthropicUsageFromRawUsage> {
  const u = usageMetadata ?? {}
  return buildAnthropicUsageFromRawUsage({
    prompt_tokens: u.promptTokenCount ?? 0,
    completion_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    prompt_tokens_details: { cached_tokens: u.cachedContentTokenCount ?? 0 },
  })
}

function blockedPromptError(data: Json): APIError | undefined {
  const reason = data.promptFeedback?.blockReason
  if (!reason) return undefined
  return APIError.generate(
    400,
    { error: { message: `Gemini blocked the prompt (${reason})` } },
    `Gemini blocked the prompt (${reason})`,
    new Headers(),
  )
}

function emptyReplyError(finishReason: string, kind?: EmptyReplyKind): APIError {
  const message = kind === 'thinking-only'
    ? `Gemini ended the reply with ${finishReason} after thinking only`
    : `Gemini ended the reply with ${finishReason} and no content`
  return APIError.generate(500, { error: { message } }, message, new Headers())
}

function unfinishedStreamError(): APIError {
  const message = 'Gemini ended the stream without a finishReason'
  return APIError.generate(500, { error: { message } }, message, new Headers())
}

/** An `error` event inside the stream, as backend.ts throws an HTTP error. */
function streamEventError(data: Json): APIError | undefined {
  const error = data.error
  if (!error || typeof error !== 'object') return undefined
  const status = typeof error.code === 'number' ? error.code : 500
  return APIError.generate(status, data, `Gemini API error ${status}: ${JSON.stringify(data)}`, new Headers())
}

/** Why a reply that stopped on its own is no answer, or undefined when it is one. */
function emptyReplyKind(
  finishReason: string | undefined,
  seen: { thinking: boolean; answer: boolean },
  reply: GeminiReplyContext,
): EmptyReplyKind | undefined {
  if (seen.answer || reply.answersStructuredOutput) return undefined
  if (finishReason !== undefined && !ANSWER_STOP_REASONS.has(finishReason)) return undefined
  if (!seen.thinking) return reply.answersToolResult ? undefined : 'empty'
  return isEnvDefinedFalsy(process.env.CLAUDIN_THINKING_ONLY_RETRY) ? undefined : 'thinking-only'
}

/**
 * Throws, and marks the retry's nudge, for a reply that is no answer — unless
 * it is the request's last attempt, which is taken as it came.
 */
function settleReply(
  finishReason: string | undefined,
  seen: { thinking: boolean; answer: boolean },
  reply: GeminiReplyContext,
): void {
  const kind = emptyReplyKind(finishReason, seen, reply)
  if (kind && (!reply.requestKey || retryEmptyReply(reply.requestKey, kind))) {
    throw emptyReplyError(finishReason ?? 'no finishReason', kind)
  }
  if (reply.requestKey) clearEmptyReply(reply.requestKey)
}

let toolUseCounter = 0
function toolUseId(call: Json): string {
  return typeof call.id === 'string' && call.id
    ? call.id
    : `toolu_gemini_${Date.now().toString(36)}_${(toolUseCounter++).toString(36)}`
}

async function* readGeminiSse(response: Response): AsyncGenerator<Json> {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (value) buffer += decoder.decode(value, { stream: !done })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = done ? '' : (events.pop() ?? '')
      for (const event of events) {
        const data = event
          .split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
          .join('\n')
        if (!data || data === '[DONE]') continue
        try {
          const parsed = JSON.parse(data)
          if (parsed && typeof parsed === 'object') yield parsed as Json
        } catch {
          // A malformed event is skipped, as gemini-cli does.
        }
      }
      if (done) return
    }
  } finally {
    reader.releaseLock()
  }
}

export async function* geminiStreamToAnthropic(
  response: Response,
  model: string,
  reply: GeminiReplyContext = {},
): AsyncGenerator<AnthropicStreamEvent> {
  yield {
    type: 'message_start',
    message: {
      id: makeMessageId(),
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: geminiUsage(undefined),
    },
  }

  let index = 0
  let open: 'thinking' | 'text' | undefined
  let sawContent = false
  let sawToolUse = false
  const seen = { thinking: false, answer: false }
  let finishReason: string | undefined
  let usageMetadata: Json | undefined

  function* close(): Generator<AnthropicStreamEvent> {
    if (!open) return
    yield { type: 'content_block_stop', index }
    index++
    open = undefined
  }

  function* openBlock(type: 'thinking' | 'text'): Generator<AnthropicStreamEvent> {
    if (open === type) return
    yield* close()
    yield {
      type: 'content_block_start',
      index,
      content_block: type === 'thinking'
        ? { type: 'thinking', thinking: '', signature: '' }
        : { type: 'text', text: '' },
    }
    open = type
  }

  for await (const chunk of readGeminiSse(response)) {
    const blocked = blockedPromptError(chunk)
    if (blocked) throw blocked
    const failed = streamEventError(chunk)
    if (failed) throw failed
    if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata
    const candidate = chunk.candidates?.[0]
    if (!candidate) continue
    if (candidate.finishReason) finishReason = candidate.finishReason

    for (const part of (candidate.content?.parts ?? []) as Json[]) {
      const signature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined

      if (part.functionCall) {
        yield* close()
        yield {
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: toolUseId(part.functionCall),
            name: part.functionCall.name,
            input: {},
            ...(signature && { signature }),
          },
        }
        yield {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(part.functionCall.args ?? {}) },
        }
        yield { type: 'content_block_stop', index }
        index++
        sawContent = true
        sawToolUse = true
        seen.answer = true
        continue
      }

      if (typeof part.text !== 'string') continue

      if (part.thought) {
        yield* openBlock('thinking')
        if (part.text) {
          yield { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: part.text } }
        }
        if (signature) {
          yield { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } }
        }
        sawContent = true
        seen.thinking = true
        continue
      }

      // The signature of a turn that thought arrives on the part after the
      // thoughts; it belongs to the thinking block still open.
      if (signature && open === 'thinking') {
        yield { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } }
      }
      if (!part.text) continue
      yield* openBlock('text')
      yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: part.text } }
      sawContent = true
      seen.answer = true
    }
  }

  yield* close()
  if (!sawContent && finishReason && RETRYABLE_EMPTY_REASONS.has(finishReason)) {
    throw emptyReplyError(finishReason)
  }
  if (finishReason === undefined && !sawToolUse && !reply.answersToolResult) throw unfinishedStreamError()
  settleReply(finishReason, seen, reply)

  yield {
    type: 'message_delta',
    delta: { stop_reason: geminiStopReason(finishReason, sawToolUse), stop_sequence: null },
    usage: geminiUsage(usageMetadata),
  }
  yield { type: 'message_stop' }
}

/** The non-streaming body (the fallback after a failed stream) as an Anthropic message. */
export function convertGeminiResponseToAnthropicMessage(
  data: Json,
  model: string,
  reply: GeminiReplyContext = {},
): Record<string, unknown> {
  const blocked = blockedPromptError(data)
  if (blocked) throw blocked
  const candidate = data.candidates?.[0]
  const finishReason: string | undefined = candidate?.finishReason
  const content: Json[] = []
  let thinking: Json | undefined

  for (const part of (candidate?.content?.parts ?? []) as Json[]) {
    const signature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined
    if (part.functionCall) {
      content.push({
        type: 'tool_use',
        id: toolUseId(part.functionCall),
        name: part.functionCall.name,
        input: part.functionCall.args ?? {},
        ...(signature && { signature }),
      })
      thinking = undefined
      continue
    }
    if (typeof part.text !== 'string') continue
    if (part.thought) {
      if (!thinking) {
        thinking = { type: 'thinking', thinking: '', signature: '' }
        content.push(thinking)
      }
      thinking.thinking += part.text
      if (signature) thinking.signature = signature
      continue
    }
    if (signature && thinking) thinking.signature = signature
    thinking = undefined
    if (part.text) content.push({ type: 'text', text: part.text })
  }

  if (content.length === 0 && finishReason && RETRYABLE_EMPTY_REASONS.has(finishReason)) {
    throw emptyReplyError(finishReason)
  }
  settleReply(finishReason, {
    thinking: content.some(block => block.type === 'thinking'),
    answer: content.some(block => block.type !== 'thinking'),
  }, reply)
  const sawToolUse = content.some(block => block.type === 'tool_use')
  return {
    id: typeof data.responseId === 'string' ? data.responseId : makeMessageId(),
    type: 'message',
    role: 'assistant',
    content,
    model: data.modelVersion ?? model,
    stop_reason: geminiStopReason(finishReason, sawToolUse),
    stop_sequence: null,
    usage: geminiUsage(data.usageMetadata),
  }
}
