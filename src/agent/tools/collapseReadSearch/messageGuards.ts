// Per-message predicates and id extraction the collapse loop branches on; moved from collapseReadSearch.ts.
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  NormalizedUserMessage,
  RenderableMessage,
  SystemStopHookSummaryMessage,
} from 'src/shared/types/message.js'
import type { ToolPermissionRecord } from 'src/shared/types/permissions.js'
import { isSkippedCall } from 'src/agent/tools/responseChain.js'
import { isUserControlResult } from 'src/memory/extract/loopDetector.js'
import { isProgressUpdateBlock } from 'src/providers/shims/claude/thinkingDisplay.js'

export function isPreToolHookSummary(
  msg: RenderableMessage,
): msg is SystemStopHookSummaryMessage {
  return (
    msg.type === 'system' &&
    msg.subtype === 'stop_hook_summary' &&
    msg.hookLabel === 'PreToolUse'
  )
}

/**
 * A prompt typed while the turn ran, or a notice that came in. It reads as a
 * reply does, so it keeps its place: it ends the group before it.
 */
export function isMidTurnPrompt(msg: RenderableMessage): boolean {
  return msg.type === 'attachment' && msg.attachment.type === 'queued_command' && !msg.attachment.isMeta
}

/**
 * Check if a message should be skipped (not break the group, just passed through).
 * This includes thinking blocks, redacted thinking, attachments, etc.
 */
export function shouldSkipMessage(msg: RenderableMessage): boolean {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    // Skip thinking blocks and other non-text, non-tool content — but not a
    // progress update: it reads as a reply, so it breaks the group where it
    // arrived, as Claude Code does, instead of waiting behind the badge.
    if (
      (content?.type === 'thinking' && !isProgressUpdateBlock(content)) ||
      content?.type === 'redacted_thinking'
    ) {
      return true
    }
  }
  if (msg.type === 'attachment') {
    return !isMidTurnPrompt(msg)
  }
  // Skip system messages
  if (msg.type === 'system') {
    return true
  }
  return false
}

/**
 * Type predicate: a message whose tool results ALL answer calls the group holds.
 */
export function isCollapsibleToolResult(
  msg: RenderableMessage,
  groupCalls: { has(toolUseId: string): boolean },
): msg is NormalizedUserMessage {
  if (msg.type !== 'user') return false
  const toolResults = msg.message.content.filter(
    (c): c is { type: 'tool_result'; tool_use_id: string } =>
      c.type === 'tool_result',
  )
  return (
    toolResults.length > 0 &&
    toolResults.every(r => groupCalls.has(r.tool_use_id))
  )
}

export type ToolUse = { id: string; name: string; input: unknown }

/** The tool uses of a message: one, or several when applyGrouping merged them. */
export function toolUsesOf(msg: RenderableMessage): ToolUse[] {
  const messages =
    msg.type === 'grouped_tool_use'
      ? msg.messages
      : msg.type === 'assistant'
        ? [msg]
        : []
  return messages.flatMap(m => {
    const content = m.message.content[0]
    return content?.type === 'tool_use'
      ? [{ id: content.id, name: content.name, input: content.input }]
      : []
  })
}

/**
 * How a call ended. `failed`, `skipped` (an earlier failure kept it from
 * running) and `stopped` all reach the model as errors. The last is no failure
 * of the call: the user refused or interrupted it, or a rule, a hook or the
 * auto-mode classifier did not let it run.
 */
type CallEnding = 'done' | 'failed' | 'skipped' | 'stopped'

/** What is left where `isUserControlResult` has no sentinel: a call cut short while it streamed in, or while its command ran. */
const CUT_SHORT_RE = /^Interrupted by user$|<error>Command was aborted before completion<\/error>/

function endingOf(
  block: { is_error?: boolean },
  text: string,
  permission: ToolPermissionRecord | undefined,
): CallEnding {
  if (block.is_error !== true) return 'done'
  if (permission?.decision === 'reject' || isUserControlResult(block) || CUT_SHORT_RE.test(text)) {
    return 'stopped'
  }
  return isSkippedCall(text) ? 'skipped' : 'failed'
}

/**
 * What a call left. `result` is what the tool returned, which a sub-agent's
 * messages do not carry; `text` is what the model read, which every call has.
 */
export type ToolOutcome = { ending: CallEnding; result: unknown; text: string }

/** The outcome of every call that has one, by tool_use id. */
export function collectToolOutcomes(messages: RenderableMessage[]): Map<string, ToolOutcome> {
  const outcomes = new Map<string, ToolOutcome>()
  function scan(msg: RenderableMessage): void {
    if (msg.type !== 'user') return
    for (const content of msg.message.content) {
      const block = content as { type: string; tool_use_id?: string; is_error?: boolean; content?: unknown }
      if (block.type === 'tool_result' && block.tool_use_id) {
        const text = typeof block.content === 'string' ? block.content : ''
        outcomes.set(block.tool_use_id, {
          ending: endingOf(block, text, msg.permissionDecision),
          result: msg.toolUseResult,
          text,
        })
      }
    }
  }
  for (const msg of messages) {
    scan(msg)
    if (msg.type === 'grouped_tool_use') {
      for (const resultMsg of msg.results) {
        scan(resultMsg)
      }
    }
  }
  return outcomes
}

/**
 * Get all tool use IDs from a collapsed read/search group.
 */
export function getToolUseIdsFromCollapsedGroup(
  message: CollapsedReadSearchGroup,
): string[] {
  return message.messages.flatMap(msg => toolUsesOf(msg).map(use => use.id))
}

/** Whether a call of the group has no result yet, so the group is not done. */
export function hasUnfinishedCall(message: CollapsedReadSearchGroup, resolvedToolUseIDs: Set<string>): boolean {
  return getToolUseIdsFromCollapsedGroup(message).some(id => !resolvedToolUseIDs.has(id))
}

/**
 * Check if any tool in a collapsed group is in progress.
 */
export function hasAnyToolInProgress(
  message: CollapsedReadSearchGroup,
  inProgressToolUseIDs: Set<string>,
): boolean {
  return getToolUseIdsFromCollapsedGroup(message).some(id =>
    inProgressToolUseIDs.has(id),
  )
}

/**
 * Get the underlying NormalizedMessage for display (timestamp/model).
 * Handles nested GroupedToolUseMessage within collapsed groups.
 * Returns a NormalizedAssistantMessage or NormalizedUserMessage (never GroupedToolUseMessage).
 */
export function getDisplayMessageFromCollapsed(
  message: CollapsedReadSearchGroup,
): Exclude<CollapsibleMessage, { type: 'grouped_tool_use' }> {
  const firstMsg = message.displayMessage
  if (firstMsg.type === 'grouped_tool_use') {
    return firstMsg.displayMessage
  }
  return firstMsg
}
