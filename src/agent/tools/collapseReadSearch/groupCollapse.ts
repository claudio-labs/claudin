// The collapse loop over the transcript and the finished CollapsedReadSearchGroup; moved from collapseReadSearch.ts.
import type { UUID } from 'crypto'
import type { Tools } from 'src/tools/Tool.js'
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  RenderableMessage,
} from 'src/shared/types/message.js'
import { MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { memoizeByItems } from 'src/shared/data/memoize.js'
import { collapsedTools } from 'src/agent/tools/collapseTools.js'
import {
  createEmptyGroup,
  type GroupAccumulator,
} from 'src/agent/tools/collapseReadSearch/groupAccumulator.js'
import { type CollapseLane, collapsibleCalls, isWriteLane } from 'src/agent/tools/collapseReadSearch/lanes.js'
import {
  collectToolOutcomes,
  isCollapsibleToolResult,
  isPreToolHookSummary,
  shouldSkipMessage,
  type ToolOutcome,
} from 'src/agent/tools/collapseReadSearch/messageGuards.js'
import { quietFailure } from 'src/agent/tools/quietFailure.js'

// A group whose messages are the ones it had is the same object, so its row can
// tell that nothing changed, and its calls are not counted again.
const groupOf = memoizeByItems<object, CollapsedReadSearchGroup>()

/** The finished group: what its calls and their results add up to. */
function createCollapsedGroup(
  group: GroupAccumulator,
  outcomes: ReadonlyMap<string, ToolOutcome>,
): CollapsedReadSearchGroup {
  let latestCall: CollapsedReadSearchGroup['latestCall']
  for (const { lane, call } of group.calls.values()) {
    const outcome = outcomes.get(call.id)
    const failed = outcome?.ending === 'failed'
    if (failed || quietFailure(outcome?.result) !== undefined) group.failedCount += 1
    if (outcome?.ending === 'skipped') group.skippedCount += lane.size?.(call) ?? 1
    lane.add(group, call, failed)
    if (!outcome) continue
    lane.result?.(group, call, outcome)
    if (outcome.ending !== 'skipped') {
      latestCall = { id: call.id, file: isWriteLane(lane) && !failed ? group.latestWritePath : undefined }
    }
  }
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
  const result: CollapsedReadSearchGroup = {
    type: 'collapsed_read_search',
    // Subtract the memory counts so regular counts only reflect non-memory operations
    searchCount: Math.max(0, group.searchCount - memorySearchCount),
    readCount: Math.max(0, totalReadCount - memoryReadCount),
    listCount: group.listCount,
    messages: group.messages,
    displayMessage: firstMsg,
    uuid: `collapsed-${firstMsg.uuid}` as UUID,
    timestamp: firstMsg.timestamp,
    latestCall,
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
  if (group.failedCount > 0) result.failedCount = group.failedCount
  if (group.failedEditCount > 0) result.failedEditCount = group.failedEditCount
  if (group.skippedCount > 0) result.skippedCount = group.skippedCount
  const hookCount = group.hookSummaries.reduce((sum, s) => sum + s.hookCount, 0)
  if (hookCount > 0) {
    result.hookTotalMs = group.hookSummaries.reduce(
      (total, { totalDurationMs, hookInfos }) =>
        total + (totalDurationMs ?? hookInfos.reduce((sum, h) => sum + (h.durationMs ?? 0), 0)),
      0,
    )
    result.hookCount = hookCount
    result.hookInfos = group.hookSummaries.flatMap(s => s.hookInfos)
  }
  if (group.writeFiles.size > 0) {
    result.writeFileStats = [...group.writeFiles].map(([path, stat]) => ({
      path,
      ...stat,
    }))
  }
  return result
}

/**
 * Collapse consecutive tool calls into summary groups.
 *
 * Rules:
 * - Groups consecutive calls that have a lane (lanes.ts), with their results
 * - A call that failed stays in, and the line says how many did
 * - Anything else that draws — assistant text, a prompt typed meanwhile, a call
 *   with no lane, a call that was refused — breaks the group
 */
export function collapseReadSearchGroups(
  messages: RenderableMessage[],
  tools: Tools,
): RenderableMessage[] {
  const result: RenderableMessage[] = []
  const foldedTools = collapsedTools(getGlobalConfig())
  const outcomes = collectToolOutcomes(messages)
  let currentGroup = createEmptyGroup()
  let deferredSkippable: RenderableMessage[] = []
  const silentCalls = new Set<string>()

  /** A message that draws nothing: no group shows it, and none starts for it. */
  function passSilent(msg: RenderableMessage): void {
    if (currentGroup.messages.length === 0) result.push(msg)
  }

  /**
   * A call whose end the line has no words for keeps its row: it was refused or
   * interrupted, its lane says it gave up or still runs, or it draws nothing
   * until it fails.
   */
  function keepsRow(lane: CollapseLane, toolUseId: string): boolean {
    const outcome = outcomes.get(toolUseId)
    if (outcome === undefined) return false
    const { ending } = outcome
    return ending === 'stopped' || (lane.silent === true && ending !== 'done') || lane.keepsRow?.(outcome) === true
  }

  function flushGroup(): void {
    if (currentGroup.messages.length === 0) {
      return
    }
    const group = currentGroup
    result.push(
      groupOf([...group.messages, ...group.hookSummaries], () => createCollapsedGroup(group, outcomes)),
    )
    for (const deferred of deferredSkippable) {
      result.push(deferred)
    }
    deferredSkippable = []
    currentGroup = createEmptyGroup()
  }

  for (const msg of messages) {
    const folding = collapsibleCalls(msg, tools, foldedTools)
    if (folding && !folding.calls.some(call => keepsRow(folding.lane, call.id))) {
      const { lane, calls } = folding
      if (lane.silent) {
        for (const call of calls) silentCalls.add(call.id)
        passSilent(msg)
        continue
      }
      for (const call of calls) currentGroup.calls.set(call.id, { lane, call })
      currentGroup.messages.push(msg as CollapsibleMessage)
    } else if (silentCalls.size > 0 && isCollapsibleToolResult(msg, silentCalls)) {
      passSilent(msg)
    } else if (isCollapsibleToolResult(msg, currentGroup.calls)) {
      currentGroup.messages.push(msg)
    } else if (currentGroup.messages.length > 0 && isPreToolHookSummary(msg)) {
      // Absorb PreToolUse hook summaries into the group instead of deferring
      currentGroup.hookSummaries.push(msg)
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
