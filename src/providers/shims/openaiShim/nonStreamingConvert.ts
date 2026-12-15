// A non-streaming Chat Completions answer as an Anthropic message (moved from messagesClient.ts's _convertNonStreamingResponse).
import { buildAnthropicUsageFromRawUsage } from 'src/providers/cache/cacheMetrics.js'
import { makeMessageId } from 'src/providers/shims/openaiShim/helpers.js'
import { extractReasoningMessage } from 'src/providers/shims/openaiShim/reasoningNormalizer.js'
import { isHy3Model, recoverXmlToolCallsFromText } from 'src/providers/shims/openaiShim/xmlToolCallParser.js'
import { stripThinkTags } from 'src/providers/shims/thinkTagSanitizer.js'
import { normalizeToolArguments } from 'src/providers/shims/toolArgumentNormalization.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'

export function convertNonStreamingResponse(
  data: {
    id?: string
    model?: string
    choices?: Array<{
      message?: {
        role?: string
        content?:
          | string
          | null
          | Array<{ type?: string; text?: string }>
        reasoning_content?: string | null
        // Aliases used by other OpenAI-compat providers (OpenRouter, etc.).
        reasoning?: string | null
        reasoning_text?: string | null
        tool_calls?: Array<{
          id: string
          function: { name: string; arguments: string }
          extra_content?: Record<string, unknown>
        }>
      }
      finish_reason?: string
    }>
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      prompt_tokens_details?: {
        cached_tokens?: number
      }
    }
  },
  model: string,
  toolNames?: Set<string>,
  opts: { kvCache?: boolean } = {},
) {
  const choice = data.choices?.[0]
  const content: Array<Record<string, unknown>> = []
  // Set when XML-embedded tool calls are recovered from the message text, so
  // the stop reason is rewritten to tool_use below.
  let recoveredXmlToolUse = false

  // Some reasoning models (e.g. GLM-5) put their chain-of-thought in a
  // reasoning field while content stays null. Different providers use
  // different aliases (`reasoning_content`, `reasoning`, `reasoning_text`,
  // `thinking`) — normalize via extractReasoningMessage. Preserve it as a
  // thinking block; do not surface it as visible assistant text.
  const reasoningText = extractReasoningMessage(
    (choice?.message ?? {}) as Record<string, unknown>,
  )
  if (reasoningText) {
    content.push({ type: 'thinking', thinking: reasoningText })
  }
  const rawContent =
    choice?.message?.content !== '' && choice?.message?.content != null
      ? choice?.message?.content
      : null
  if (typeof rawContent === 'string' && rawContent) {
    // Recover XML-embedded tool calls (GLM/Qwen/Hermes/HY3 emit `<tool_call>…`
    // as text instead of structured tool_calls). Gated by the request tool set
    // and the kill-switch; unknown names / no parse fall through to plain text.
    const xmlEnabled =
      !!toolNames &&
      toolNames.size > 0 &&
      !isEnvTruthy(process.env.CLAUDIN_DISABLE_XML_TOOL_CALLS)
    const recovered = xmlEnabled
      ? recoverXmlToolCallsFromText(rawContent, {
        allowHy3: isHy3Model(model),
        toolNames,
      })
      : null
    if (recovered) {
      if (recovered.visibleText) {
        content.push({ type: 'text', text: recovered.visibleText })
      }
      for (const tc of recovered.calls) {
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: normalizeToolArguments(tc.name, JSON.stringify(tc.arguments)),
        })
      }
      recoveredXmlToolUse = true
    } else {
      content.push({
        type: 'text',
        text: stripThinkTags(rawContent),
      })
    }
  } else if (Array.isArray(rawContent) && rawContent.length > 0) {
    const parts: string[] = []
    for (const part of rawContent) {
      if (
        part &&
        typeof part === 'object' &&
        part.type === 'text' &&
        typeof part.text === 'string'
      ) {
        parts.push(part.text)
      }
    }
    const joined = parts.join('\n')
    if (joined) {
      content.push({
        type: 'text',
        text: stripThinkTags(joined),
      })
    }
  }

  if (choice?.message?.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      const input = normalizeToolArguments(tc.function.name, tc.function.arguments)
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input,
        ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
        // Extract Gemini signature from extra_content
        ...((tc.extra_content?.google as any)?.thought_signature
          ? { signature: (tc.extra_content?.google as any).thought_signature }
          : {}),
      })
    }
  }

  const stopReason =
    recoveredXmlToolUse || choice?.finish_reason === 'tool_calls'
      ? 'tool_use'
      : choice?.finish_reason === 'length'
        ? 'max_tokens'
        : 'end_turn'

  if (choice?.finish_reason === 'content_filter' || choice?.finish_reason === 'safety') {
    content.push({
      type: 'text',
      text: '\n\n[Content blocked by provider safety filter]',
    })
  }

  return {
    id: data.id ?? makeMessageId(),
    type: 'message',
    role: 'assistant',
    content,
    model: data.model ?? model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: buildAnthropicUsageFromRawUsage(
      data.usage as unknown as Record<string, unknown> | undefined,
      { kvCache: opts.kvCache },
    ),
  }
}
