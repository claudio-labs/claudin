// Per-message predicates and id extraction the collapse loop branches on; moved from collapseReadSearch.ts.
import type { Tools } from 'src/tools/Tool.js'
import {
  readPathsOf,
  recordedReadTargets,
} from 'src/tools/FileReadTool/readMulti.js'
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  RenderableMessage,
  SystemStopHookSummaryMessage,
} from 'src/shared/types/message.js'
import { isProgressUpdateBlock } from 'src/providers/shims/claude/thinkingDisplay.js'
import { getShellLane } from 'src/agent/tools/collapseReadSearch/shellLanes.js'
import { getCollapsibleToolInfo, isToolSearchOrRead } from 'src/agent/tools/collapseReadSearch/toolInfo.js'

/**
 * Check if a message is assistant text that should break a group.
 */
export function isTextBreaker(msg: RenderableMessage): boolean {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (content?.type === 'text' && content.text.trim().length > 0) {
      return true
    }
  }
  return false
}

/**
 * Check if a message is a non-collapsible tool use that should break a group.
 * This includes tool uses like Edit, Write, etc.
 */
export function isNonCollapsibleToolUse(
  msg: RenderableMessage,
  tools: Tools,
): boolean {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (
      content?.type === 'tool_use' &&
      !isToolSearchOrRead(content.name, content.input, tools)
    ) {
      return true
    }
  }
  if (msg.type === 'grouped_tool_use') {
    const firstContent = msg.messages[0]?.message.content[0]
    if (
      firstContent?.type === 'tool_use' &&
      !isToolSearchOrRead(msg.toolName, firstContent.input, tools)
    ) {
      return true
    }
  }
  return false
}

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
  // Skip attachment messages
  if (msg.type === 'attachment') {
    return true
  }
  // Skip system messages
  if (msg.type === 'system') {
    return true
  }
  return false
}

/**
 * Type predicate: Check if a message is a collapsible tool use.
 */
export function isCollapsibleToolUse(
  msg: RenderableMessage,
  tools: Tools,
): msg is CollapsibleMessage {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    return (
      content?.type === 'tool_use' &&
      isToolSearchOrRead(content.name, content.input, tools)
    )
  }
  if (msg.type === 'grouped_tool_use') {
    const firstContent = msg.messages[0]?.message.content[0]
    return (
      firstContent?.type === 'tool_use' &&
      isToolSearchOrRead(msg.toolName, firstContent.input, tools)
    )
  }
  return false
}

/**
 * Type predicate: Check if a message is a tool result for collapsible tools.
 * Returns true if ALL tool results in the message are for tracked collapsible tools.
 */
export function isCollapsibleToolResult(
  msg: RenderableMessage,
  collapsibleToolUseIds: Set<string>,
): msg is CollapsibleMessage {
  if (msg.type === 'user') {
    const toolResults = msg.message.content.filter(
      (c): c is { type: 'tool_result'; tool_use_id: string } =>
        c.type === 'tool_result',
    )
    // Only return true if there are tool results AND all of them are for collapsible tools
    return (
      toolResults.length > 0 &&
      toolResults.every(r => collapsibleToolUseIds.has(r.tool_use_id))
    )
  }
  return false
}

/**
 * Get all tool use IDs from a single message (handles grouped tool uses).
 */
export function getToolUseIdsFromMessage(msg: RenderableMessage): string[] {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (content?.type === 'tool_use') {
      return [content.id]
    }
  }
  if (msg.type === 'grouped_tool_use') {
    return msg.messages
      .map(m => {
        const content = m.message.content[0]
        return content.type === 'tool_use' ? content.id : ''
      })
      .filter(Boolean)
  }
  return []
}

/**
 * tool_use_ids whose result came back as an error. A failed write must not be
 * folded away: the collapsed group's verbose view only renders a result when
 * it resolved without error, so the failure — including a denied permission,
 * which arrives the same way — would be invisible even under Ctrl+O.
 */
export function collectErroredToolUseIds(messages: RenderableMessage[]): Set<string> {
  const ids = new Set<string>()
  function scan(msg: RenderableMessage): void {
    if (msg.type !== 'user') return
    for (const content of msg.message.content) {
      const block = content as { type: string; tool_use_id?: string; is_error?: boolean }
      if (block.type === 'tool_result' && block.is_error && block.tool_use_id) {
        ids.add(block.tool_use_id)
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
  return ids
}

/**
 * A write, an MCP call or a Git batch (its lane's breaksOutOnError) whose
 * result errored — breaks the group instead of joining it. A finished badge has
 * no error marker, so inside the group the failure would be invisible.
 */
export function isErroredBreakoutToolUse(
  msg: RenderableMessage,
  tools: Tools,
  erroredToolUseIds: Set<string>,
): boolean {
  if (erroredToolUseIds.size === 0) {
    return false
  }
  const info = getCollapsibleToolInfo(msg, tools)
  const breaksOut =
    info?.isWrite ||
    info?.mcpServerName ||
    (info?.isShell && getShellLane(info.name)?.breaksOutOnError)
  if (!breaksOut) {
    return false
  }
  return getToolUseIdsFromMessage(msg).some(id => erroredToolUseIds.has(id))
}

/**
 * Get all tool use IDs from a collapsed read/search group.
 */
export function getToolUseIdsFromCollapsedGroup(
  message: CollapsedReadSearchGroup,
): string[] {
  const ids: string[] = []
  for (const msg of message.messages) {
    ids.push(...getToolUseIdsFromMessage(msg))
  }
  return ids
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

/**
 * Count the number of tool uses in a message (handles grouped tool uses).
 */
export function countToolUses(msg: RenderableMessage): number {
  if (msg.type === 'grouped_tool_use') {
    return msg.messages.length
  }
  return 1
}

/**
 * Extract file paths from read tool inputs in a message.
 * Returns an array of file paths (may have duplicates if same file is read multiple times in one grouped message).
 * A batch Read (readMulti.ts) contributes every path it names.
 */
export function getFilePathsFromReadMessage(msg: RenderableMessage): string[] {
  const paths: string[] = []

  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (content?.type === 'tool_use') {
      paths.push(...readPathsOf(recordedReadTargets(content.input)))
    }
  } else if (msg.type === 'grouped_tool_use') {
    for (const m of msg.messages) {
      const content = m.message.content[0]
      if (content?.type === 'tool_use') {
        paths.push(...readPathsOf(recordedReadTargets(content.input)))
      }
    }
  }

  return paths
}
