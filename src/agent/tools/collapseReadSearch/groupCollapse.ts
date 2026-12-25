// The collapse loop over the transcript and the finished CollapsedReadSearchGroup; moved from collapseReadSearch.ts.
import type { UUID } from 'crypto'
import type { Tools } from 'src/tools/Tool.js'
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  NormalizedUserMessage,
  RenderableMessage,
} from 'src/shared/types/message.js'
import { MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js'
import {
  createEmptyGroup,
  type GroupAccumulator,
  setHint,
} from 'src/agent/tools/collapseReadSearch/groupAccumulator.js'
import { type CollapseLane, collapsibleCalls } from 'src/agent/tools/collapseReadSearch/lanes.js'
import {
  collectToolOutcomes,
  isCollapsibleToolResult,
  isPreToolHookSummary,
  shouldSkipMessage,
} from 'src/agent/tools/collapseReadSearch/messageGuards.js'

function createCollapsedGroup(
  group: GroupAccumulator,
): CollapsedReadSearchGroup {
  const firstMsg = group.messages[0]!
  // When file-path-based reads exist, use unique file count (Set.size) only.
  // Adding bash operation count on top would double-count — e.g. Read(README.md)
  // followed by Bash(wc -l README.md) should still show as 1 file, not 2.
  // Fall back to operation count only when there are no file-path reads (bash-only).
  const totalReadCount =
    group.readFilePaths.size > 0
      ? group.readFilePaths.size
      : group.readOperationCount
  // Every scope's read paths ⊆ readFilePaths (both populated from Read tool
  // calls), so their sizes are safe to subtract from totalReadCount below.
  const memoryOps: NonNullable<CollapsedReadSearchGroup['memoryOps']> = {}
  let memorySearchCount = 0
  let memoryReadCount = 0
  for (const scope of MEMORY_SCOPES) {
    const ops = group.memoryOps[scope]
    const read = ops.readFilePaths.size
    memorySearchCount += ops.search
    memoryReadCount += read
    if (ops.search > 0 || read > 0 || ops.write > 0) {
      memoryOps[scope] = { search: ops.search, read, write: ops.write }
    }
  }
  const nonMemReadFilePaths = [...group.readFilePaths].filter(
    p => !MEMORY_SCOPES.some(scope => group.memoryOps[scope].readFilePaths.has(p)),
  )
  const result: CollapsedReadSearchGroup = {
    type: 'collapsed_read_search',
    // Subtract the memory counts so regular counts only reflect non-memory operations
    searchCount: Math.max(0, group.searchCount - memorySearchCount),
    readCount: Math.max(0, totalReadCount - memoryReadCount),
    listCount: group.listCount,
    readFilePaths: nonMemReadFilePaths,
    searchArgs: group.nonMemSearchArgs,
    latestDisplayHint: group.latestDisplayHint,
    messages: group.messages,
    displayMessage: firstMsg,
    uuid: `collapsed-${firstMsg.uuid}` as UUID,
    timestamp: firstMsg.timestamp,
  }
  // Set only when a scope saw activity, so a group without memory keeps its shape.
  if (Object.keys(memoryOps).length > 0) {
    result.memoryOps = memoryOps
  }
  if (group.mcpCallCount > 0) {
    result.mcpCallCount = group.mcpCallCount
    result.mcpServerNames = [...group.mcpServerNames]
  }
  if (group.bashCount > 0) {
    result.bashCount = group.bashCount
    result.gitOpBashCount = group.gitOpBashCount
  }
  if (group.commits.length > 0) result.commits = group.commits
  if (group.pushes.length > 0) result.pushes = group.pushes
  if (group.branches.length > 0) result.branches = group.branches
  if (group.prs.length > 0) result.prs = group.prs
  if (group.waits.size > 0) result.waits = [...group.waits.values()]
  if (group.hookCount > 0) {
    result.hookTotalMs = group.hookTotalMs
    result.hookCount = group.hookCount
    result.hookInfos = group.hookInfos
  }
  if (group.writeFiles.size > 0) {
    result.writeFileStats = [...group.writeFiles].map(([path, stat]) => ({
      path,
      ...stat,
    }))
    if (group.latestIsWrite && group.latestWritePath !== undefined) {
      result.latestWriteFile = group.latestWritePath
    }
  }
  return result
}

/** Hands each tool result of a message to the lane of the call it answers. */
function foldResults(group: GroupAccumulator, msg: NormalizedUserMessage): void {
  for (const block of msg.message.content) {
    if (block.type !== 'tool_result') continue
    const folded = group.calls.get(block.tool_use_id)
    folded?.lane.result?.(group, folded.call, msg.toolUseResult)
  }
}

/**
 * Collapse consecutive tool calls into summary groups.
 *
 * Rules:
 * - Groups consecutive calls that have a lane (lanes.ts), with their results
 * - Anything else that draws — assistant text, a call with no lane, a call
 *   that failed — breaks the group
 */
export function collapseReadSearchGroups(
  messages: RenderableMessage[],
  tools: Tools,
): RenderableMessage[] {
  const result: RenderableMessage[] = []
  const outcomes = collectToolOutcomes(messages)
  let currentGroup = createEmptyGroup()
  let deferredSkippable: RenderableMessage[] = []

  /**
   * No failed call folds, whatever its tool: a finished group has no error
   * marker, so inside it the failure would be invisible.
   */
  function hasFailed(lane: CollapseLane, toolUseId: string): boolean {
    const outcome = outcomes.get(toolUseId)
    return outcome !== undefined && (outcome.isError || lane.failed?.(outcome.result) === true)
  }

  function flushGroup(): void {
    if (currentGroup.messages.length === 0) {
      return
    }
    // Calls that draw nothing are no group when nothing else is around them.
    if ([...currentGroup.calls.values()].every(({ lane }) => lane.silent)) {
      result.push(...currentGroup.messages)
    } else {
      result.push(createCollapsedGroup(currentGroup))
    }
    for (const deferred of deferredSkippable) {
      result.push(deferred)
    }
    deferredSkippable = []
    currentGroup = createEmptyGroup()
  }

  for (const msg of messages) {
    const folding = collapsibleCalls(msg, tools)
    if (folding?.calls.some(call => hasFailed(folding.lane, call.id))) {
      // Its result lands on the next message, which no longer matches any id in
      // the group and therefore breaks it too — call and error stay together.
      flushGroup()
      result.push(msg)
    } else if (folding) {
      const { lane, calls } = folding
      for (const call of calls) {
        currentGroup.calls.set(call.id, { lane, call })
        lane.add(currentGroup, call)
        const hint = lane.hint?.(call)
        if (hint !== undefined) setHint(currentGroup, hint)
      }
      currentGroup.messages.push(msg as CollapsibleMessage)
      if (msg.type === 'grouped_tool_use') {
        // applyGrouping consumed the user messages that held these results,
        // so they never reach the tool_result branch below.
        for (const resultMsg of msg.results) {
          foldResults(currentGroup, resultMsg)
        }
      }
    } else if (isCollapsibleToolResult(msg, currentGroup.calls)) {
      currentGroup.messages.push(msg)
      foldResults(currentGroup, msg)
    } else if (currentGroup.messages.length > 0 && isPreToolHookSummary(msg)) {
      // Absorb PreToolUse hook summaries into the group instead of deferring
      currentGroup.hookCount += msg.hookCount
      currentGroup.hookTotalMs +=
        msg.totalDurationMs ??
        msg.hookInfos.reduce((sum, h) => sum + (h.durationMs ?? 0), 0)
      currentGroup.hookInfos.push(...msg.hookInfos)
    } else if (shouldSkipMessage(msg)) {
      // Don't flush the group for skippable messages (thinking, attachments, system)
      // If a group is in progress, defer these messages to output after the collapsed group
      // This preserves the visual ordering where the collapsed badge appears at the position
      // of the first tool use, not displaced by intervening skippable messages.
      // Exception: nested_memory attachments are pushed through even during a group so
      // ⎿ Loaded lines cluster tightly instead of being split by the badge's marginTop.
      if (
        currentGroup.messages.length > 0 &&
        !(msg.type === 'attachment' && msg.attachment.type === 'nested_memory')
      ) {
        deferredSkippable.push(msg)
      } else {
        result.push(msg)
      }
    } else {
      flushGroup()
      result.push(msg)
    }
  }

  flushGroup()
  return result
}
