// Usage write-back and accounting for a streamed reply (applyMessageDeltaToLastMessage, updateUsage, accumulateUsage) — moved from streaming.ts.
import type {
  BetaContextManagementResponse,
  BetaMessageDeltaUsage,
  BetaStopReason,
  BetaUsage,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs";
import type { AssistantMessage } from "src/shared/types/message.js";
import type { NonNullableUsage } from "src/providers/transport/logging.js";

/**
 * Writes message_delta fields back onto the last yielded assistant message.
 * Messages are created at content_block_stop from partialMessage, which was
 * set at message_start before any tokens were generated (output_tokens: 0,
 * stop_reason: null). message_delta arrives after content_block_stop with
 * the real values.
 *
 * context_management (server-side applied edits, e.g. clear_tool_uses under
 * the retain cache profile) is only delivered on message_delta — without
 * this copy the evidence never reaches message history, and Read's dedup
 * cannot tell that an earlier tool_result was cleared server-side (see
 * FileReadTool/serverClearingDetection.ts).
 *
 * IMPORTANT: Use direct property mutation, not object replacement.
 * The transcript write queue holds a reference to message.message
 * and serializes it lazily (100ms flush interval). Object
 * replacement ({ ...lastMsg.message, usage }) would disconnect
 * the queued reference; direct mutation ensures the transcript
 * captures the final values.
 */
export function applyMessageDeltaToLastMessage(
  lastMsg: AssistantMessage | undefined,
  usage: BetaUsage,
  stopReason: BetaStopReason | null,
  contextManagement: BetaContextManagementResponse | null | undefined,
): void {
  if (!lastMsg) return;
  lastMsg.message.usage = usage;
  lastMsg.message.stop_reason = stopReason;
  if (contextManagement) {
    lastMsg.message.context_management = contextManagement;
  }
}

/**
 * Updates usage statistics with new values from streaming API events.
 * Note: Anthropic's streaming API provides cumulative usage totals, not incremental deltas.
 * Each event contains the complete usage up to that point in the stream.
 *
 * Input-related tokens (input_tokens, cache_creation_input_tokens, cache_read_input_tokens)
 * are typically set in message_start and remain constant. message_delta events may send
 * explicit 0 values for these fields, which should not overwrite the values from message_start.
 * We only update these fields if they have a non-null, non-zero value.
 */
export function updateUsage(
  usage: Readonly<NonNullableUsage>,
  partUsage: BetaMessageDeltaUsage | undefined,
): NonNullableUsage {
  if (!partUsage) {
    return { ...usage };
  }
  return {
    input_tokens:
      partUsage.input_tokens !== null && partUsage.input_tokens > 0
        ? partUsage.input_tokens
        : usage.input_tokens,
    cache_creation_input_tokens:
      partUsage.cache_creation_input_tokens !== null &&
      partUsage.cache_creation_input_tokens > 0
        ? partUsage.cache_creation_input_tokens
        : usage.cache_creation_input_tokens,
    cache_read_input_tokens:
      partUsage.cache_read_input_tokens !== null &&
      partUsage.cache_read_input_tokens > 0
        ? partUsage.cache_read_input_tokens
        : usage.cache_read_input_tokens,
    output_tokens: partUsage.output_tokens ?? usage.output_tokens,
    output_tokens_details: {
      thinking_tokens:
        partUsage.output_tokens_details?.thinking_tokens ??
        usage.output_tokens_details.thinking_tokens,
    },
    server_tool_use: {
      web_search_requests:
        partUsage.server_tool_use?.web_search_requests ??
        usage.server_tool_use.web_search_requests,
      web_fetch_requests:
        partUsage.server_tool_use?.web_fetch_requests ??
        usage.server_tool_use.web_fetch_requests,
    },
    service_tier: usage.service_tier,
    cache_creation: {
      // SDK type BetaMessageDeltaUsage is missing cache_creation, but it's real!
      ephemeral_1h_input_tokens:
        (partUsage as BetaUsage).cache_creation?.ephemeral_1h_input_tokens ??
        usage.cache_creation.ephemeral_1h_input_tokens,
      ephemeral_5m_input_tokens:
        (partUsage as BetaUsage).cache_creation?.ephemeral_5m_input_tokens ??
        usage.cache_creation.ephemeral_5m_input_tokens,
    },
    inference_geo: usage.inference_geo,
    iterations: partUsage.iterations ?? usage.iterations,
    speed: (partUsage as BetaUsage).speed ?? usage.speed,
  };
}

/**
 * Accumulates usage from one message into a total usage object.
 * Used to track cumulative usage across multiple assistant turns.
 */
export function accumulateUsage(
  totalUsage: Readonly<NonNullableUsage>,
  messageUsage: Readonly<NonNullableUsage>,
): NonNullableUsage {
  return {
    input_tokens: totalUsage.input_tokens + messageUsage.input_tokens,
    cache_creation_input_tokens:
      totalUsage.cache_creation_input_tokens +
      messageUsage.cache_creation_input_tokens,
    cache_read_input_tokens:
      totalUsage.cache_read_input_tokens + messageUsage.cache_read_input_tokens,
    output_tokens: totalUsage.output_tokens + messageUsage.output_tokens,
    output_tokens_details: {
      thinking_tokens:
        totalUsage.output_tokens_details.thinking_tokens +
        messageUsage.output_tokens_details.thinking_tokens,
    },
    server_tool_use: {
      web_search_requests:
        totalUsage.server_tool_use.web_search_requests +
        messageUsage.server_tool_use.web_search_requests,
      web_fetch_requests:
        totalUsage.server_tool_use.web_fetch_requests +
        messageUsage.server_tool_use.web_fetch_requests,
    },
    service_tier: messageUsage.service_tier, // Use the most recent service tier
    cache_creation: {
      ephemeral_1h_input_tokens:
        totalUsage.cache_creation.ephemeral_1h_input_tokens +
        messageUsage.cache_creation.ephemeral_1h_input_tokens,
      ephemeral_5m_input_tokens:
        totalUsage.cache_creation.ephemeral_5m_input_tokens +
        messageUsage.cache_creation.ephemeral_5m_input_tokens,
    },
    inference_geo: messageUsage.inference_geo, // Use the most recent
    iterations: messageUsage.iterations, // Use the most recent
    speed: messageUsage.speed, // Use the most recent
  };
}
