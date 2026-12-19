// The collapse loop over the transcript and the finished CollapsedReadSearchGroup; moved from collapseReadSearch.ts.
import type { UUID } from 'crypto'
import { findToolByName, type Tools } from 'src/tools/Tool.js'
import { mcpCallText } from 'src/tools/MCPTool/callLabel.js'
import type {
  CollapsedReadSearchGroup,
  RenderableMessage,
} from 'src/shared/types/message.js'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { isFullscreenEnvEnabled } from 'src/terminal/render/fullscreen.js'
import { isAutoManagedMemoryFile } from 'src/memory/memdir/memoryFileDetection.js'
import { MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js'
import {
  createEmptyGroup,
  type GroupAccumulator,
  setHint,
} from 'src/agent/tools/collapseReadSearch/groupAccumulator.js'
import {
  applyWriteResult,
  applyWriteResultsFromMessage,
  recordWriteFile,
  scanShellResultForGitOps,
} from 'src/agent/tools/collapseReadSearch/groupResults.js'
import {
  getMemoryWritePathsFromMessage,
  memoryFileScope,
  memorySearchScope,
} from 'src/agent/tools/collapseReadSearch/memoryScope.js'
import {
  collectErroredToolUseIds,
  countToolUses,
  getFilePathsFromReadMessage,
  getToolUseIdsFromMessage,
  isCollapsibleToolResult,
  isCollapsibleToolUse,
  isErroredBreakoutToolUse,
  isNonCollapsibleToolUse,
  isPreToolHookSummary,
  isTextBreaker,
  shouldSkipMessage,
} from 'src/agent/tools/collapseReadSearch/messageGuards.js'
import { capHint, commandAsHint, getShellLane } from 'src/agent/tools/collapseReadSearch/shellLanes.js'
import { getCollapsibleToolInfo } from 'src/agent/tools/collapseReadSearch/toolInfo.js'
import { getWriteTargetsFromMessage } from 'src/agent/tools/collapseReadSearch/writeTargets.js'
import { patternsOf } from 'src/tools/GrepTool/grepQueries.js'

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
    // REPL operations are intentionally not collapsed (see isCollapsible: false at line 32),
    // so replCount in collapsed groups is always 0. The replCount field is kept for
    // sub-agent progress display in AgentTool/UI.tsx which has a separate code path.
    replCount: 0,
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
  if ((group.mcpCallCount ?? 0) > 0) {
    result.mcpCallCount = group.mcpCallCount
    result.mcpServerNames = [...(group.mcpServerNames ?? [])]
  }
  if (isFullscreenEnvEnabled()) {
    if ((group.bashCount ?? 0) > 0) {
      result.bashCount = group.bashCount
      result.gitOpBashCount = group.gitOpBashCount
    }
    if ((group.commits?.length ?? 0) > 0) result.commits = group.commits
    if ((group.pushes?.length ?? 0) > 0) result.pushes = group.pushes
    if ((group.branches?.length ?? 0) > 0) result.branches = group.branches
    if ((group.prs?.length ?? 0) > 0) result.prs = group.prs
  }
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

/**
 * Collapse consecutive Read/Search operations into summary groups.
 *
 * Rules:
 * - Groups consecutive search/read tool uses (Grep, Glob, Read, and Bash search/read commands)
 * - Includes their corresponding tool results in the group
 * - Breaks groups when assistant text appears
 */
export function collapseReadSearchGroups(
  messages: RenderableMessage[],
  tools: Tools,
): RenderableMessage[] {
  const result: RenderableMessage[] = []
  const erroredToolUseIds = collectErroredToolUseIds(messages)
  let currentGroup = createEmptyGroup()
  let deferredSkippable: RenderableMessage[] = []

  function flushGroup(): void {
    if (currentGroup.messages.length === 0) {
      return
    }
    result.push(createCollapsedGroup(currentGroup))
    for (const deferred of deferredSkippable) {
      result.push(deferred)
    }
    deferredSkippable = []
    currentGroup = createEmptyGroup()
  }

  for (const msg of messages) {
    if (isErroredBreakoutToolUse(msg, tools, erroredToolUseIds)) {
      // Its result lands on the next message, which no longer matches any id in
      // the group and therefore breaks it too — error and diff stay together.
      flushGroup()
      result.push(msg)
    } else if (isCollapsibleToolUse(msg, tools)) {
      // This is a collapsible tool use - type predicate narrows to CollapsibleMessage
      const toolInfo = getCollapsibleToolInfo(msg, tools)!

      if (toolInfo.isMemoryWrite) {
        // Memory file write/edit/patch, one per file, counted for the
        // directory each lands in (a Patch can write more than one)
        for (const path of getMemoryWritePathsFromMessage(msg)) {
          currentGroup.memoryOps[memoryFileScope(path)].write += 1
        }
      } else if (toolInfo.isAbsorbedSilently) {
        // Snip/ToolSearch absorbed silently — no count, no summary text.
        // Hidden from the default view but still shown in verbose mode
        // (Ctrl+O) via the groupMessages iteration in CollapsedReadSearchContent.
      } else if (toolInfo.isWrite) {
        // Files come from the input so the row appears while the write runs;
        // the line counts arrive with the result. The ⎿ line follows the last
        // file written; one the input cannot name (a Refactor rename, a
        // relative path) is named by its result.
        currentGroup.latestIsWrite = true
        currentGroup.latestWritePath = undefined
        for (const target of getWriteTargetsFromMessage(msg, toolInfo.name)) {
          recordWriteFile(currentGroup, target.path, target.kind)
        }
        for (const id of getToolUseIdsFromMessage(msg)) {
          currentGroup.writeToolNames.set(id, toolInfo.name)
        }
        if (msg.type === 'grouped_tool_use') {
          // applyGrouping consumed the user messages that held these results,
          // so they never reach the tool_result branch below.
          for (const resultMsg of msg.results) {
            applyWriteResult(currentGroup, toolInfo.name, resultMsg.toolUseResult)
          }
        }
      } else if (toolInfo.mcpServerName) {
        // Any MCP call — counted separately so the summary says
        // "Called slack N times" instead of "Read N files".
        const count = countToolUses(msg)
        currentGroup.mcpCallCount = (currentGroup.mcpCallCount ?? 0) + count
        currentGroup.mcpServerNames?.add(toolInfo.mcpServerName)
        // The call itself, as the detail view shows it — the header already
        // names the server, but a group can call more than one.
        const mcpInfo = findToolByName(tools, toolInfo.name)?.mcpInfo
        if (mcpInfo) {
          setHint(currentGroup, capHint(mcpCallText(mcpInfo, toolInfo.input)))
        }
      } else if (isFullscreenEnvEnabled() && toolInfo.isShell) {
        // Non-search/read shell call — counted separately so the summary
        // says "Ran N shell commands" instead of breaking the group.
        const lane = getShellLane(toolInfo.name)!
        const commands = lane.commands(toolInfo.input)
        const count = countToolUses(msg) * Math.max(commands.length, 1)
        currentGroup.bashCount = (currentGroup.bashCount ?? 0) + count
        if (commands.length > 0) {
          setHint(currentGroup, lane.hint(commands))
          // Remember tool_use_id → commands so the result (arriving next) can
          // be scanned for commit SHA / PR URL.
          for (const id of getToolUseIdsFromMessage(msg)) {
            currentGroup.shellCalls?.set(id, { lane, commands })
          }
        }
      } else if (toolInfo.isList) {
        // Directory-listing bash commands (ls, tree, du) — counted separately
        // so the summary says "Listed N directories" instead of "Read N files".
        currentGroup.listCount += countToolUses(msg)
        const input = toolInfo.input as { command?: string } | undefined
        if (input?.command) {
          setHint(currentGroup, commandAsHint(input.command))
        }
      } else if (toolInfo.isSearch) {
        // Use the isSearch flag from the tool to properly categorize bash search commands
        // A Grep with several queries searched for each of their patterns.
        const patterns = patternsOf(toolInfo.input)
        const count = Math.max(countToolUses(msg), patterns.length)
        currentGroup.searchCount += count
        // Check if the search targets memory (via path, glob pattern or command)
        const searchScope = memorySearchScope(toolInfo.input)
        if (searchScope) {
          currentGroup.memoryOps[searchScope].search += count
        } else {
          // Regular (non-memory) search — collect pattern for display
          for (const pattern of patterns) {
            currentGroup.nonMemSearchArgs.push(pattern)
            setHint(currentGroup, `"${pattern}"`)
          }
        }
      } else {
        // For reads, track unique file paths instead of counting operations
        const filePaths = getFilePathsFromReadMessage(msg)
        for (const filePath of filePaths) {
          currentGroup.readFilePaths.add(filePath)
          if (isAutoManagedMemoryFile(filePath)) {
            currentGroup.memoryOps[memoryFileScope(filePath)].readFilePaths.add(filePath)
          } else {
            // Non-memory file read — update display hint
            setHint(currentGroup, getDisplayPath(filePath))
          }
        }
        // If no file paths found (e.g., Bash read commands like ls, cat), count the operations
        if (filePaths.length === 0) {
          currentGroup.readOperationCount += countToolUses(msg)
          // Use the Bash command as the display hint (truncated for readability)
          const input = toolInfo.input as { command?: string } | undefined
          if (input?.command) {
            setHint(currentGroup, commandAsHint(input.command))
          }
        }
      }

      // Track tool use IDs for matching results
      for (const id of getToolUseIdsFromMessage(msg)) {
        currentGroup.toolUseIds.add(id)
      }

      currentGroup.messages.push(msg)
    } else if (isCollapsibleToolResult(msg, currentGroup.toolUseIds)) {
      currentGroup.messages.push(msg)
      // Scan shell results for commit SHAs / PR URLs to surface in the summary
      if (isFullscreenEnvEnabled() && currentGroup.shellCalls?.size) {
        scanShellResultForGitOps(msg, currentGroup)
      }
      if (currentGroup.writeToolNames.size > 0) {
        applyWriteResultsFromMessage(msg, currentGroup)
      }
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
    } else if (isTextBreaker(msg)) {
      // Assistant text breaks the group
      flushGroup()
      result.push(msg)
    } else if (isNonCollapsibleToolUse(msg, tools)) {
      // Non-collapsible tool use breaks the group
      flushGroup()
      result.push(msg)
    } else {
      // User messages with non-collapsible tool results break the group
      flushGroup()
      result.push(msg)
    }
  }

  flushGroup()
  return result
}
