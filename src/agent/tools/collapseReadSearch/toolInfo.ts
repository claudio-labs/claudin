// Whether a tool use is a collapsible search/read/list/write/shell/MCP call; moved from collapseReadSearch.ts.
import { findToolByName, type Tools } from 'src/tools/Tool.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { GIT_TOOL_NAME } from 'src/tools/GitTool/prompt.js'
import { getReplPrimitiveTools } from 'src/agent/tools/primitiveTools.js'
import { TOOL_SEARCH_TOOL_NAME } from 'src/tools/ToolSearchTool/prompt.js'
import type { RenderableMessage } from 'src/shared/types/message.js'
import { isFullscreenEnvEnabled } from 'src/terminal/render/fullscreen.js'
import { memoryWritePaths } from 'src/agent/tools/collapseReadSearch/memoryScope.js'
import { getWriteTargets, isWriteCollapseEnabled } from 'src/agent/tools/collapseReadSearch/writeTargets.js'

/**
 * Result of checking if a tool use is a search or read operation.
 */
export type SearchOrReadResult = {
  isCollapsible: boolean
  isSearch: boolean
  isRead: boolean
  isList: boolean
  /** True if this is a Write/Edit/Patch that writes memory files only */
  isMemoryWrite: boolean
  /**
   * True for meta-operations that should be absorbed into a collapse group
   * without incrementing any count (Snip, ToolSearch). They remain visible
   * in verbose mode via the groupMessages iteration.
   */
  isAbsorbedSilently: boolean
  /** MCP server name when this is an MCP tool */
  mcpServerName?: string
  /** A shell-lane call (see SHELL_LANES) that is NOT a search/read (under fullscreen mode) */
  isShell?: boolean
  /** True for Write/Edit/Patch/Refactor outside the memory dir */
  isWrite: boolean
}

/**
 * Checks if a tool is a search/read operation using the tool's isSearchOrReadCommand method.
 * Also treats Write/Edit of memory files as collapsible.
 * Returns detailed information about whether it's a search or read operation.
 */
export function getToolSearchOrReadInfo(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): SearchOrReadResult {
  // Memory file writes/edits/patches are collapsible
  if (memoryWritePaths(toolInput) !== null) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isMemoryWrite: true,
      isAbsorbedSilently: false,
      isWrite: false,
    }
  }

  // Meta-operations absorbed silently: ToolSearch (lazy tool schema loading)
  // should not break a collapse group or contribute to its count, but stays
  // visible in verbose mode.
  if (isFullscreenEnvEnabled() && toolName === TOOL_SEARCH_TOOL_NAME) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isMemoryWrite: false,
      isAbsorbedSilently: true,
      isWrite: false,
    }
  }

  // Writes outside the memory dir. Checked after the memory arm so a memory
  // write keeps saying "Wrote 1 private memory", and before the search/read fallback
  // because none of these tools implements isSearchOrReadCommand. A tool the
  // user left out of "Collapse edits" falls through and keeps its own block.
  if (isWriteCollapseEnabled(toolName) && getWriteTargets(toolName, toolInput)) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
      isWrite: true,
    }
  }

  // Git has no isSearchOrReadCommand of its own: under fullscreen every call
  // joins the shell lane, as a Bash command that is not search/read does.
  if (isFullscreenEnvEnabled() && toolName === GIT_TOOL_NAME) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
      isWrite: false,
      isShell: true,
    }
  }

  // Fallback to the primitive list: hasEmbeddedSearchTools() strips Glob/Grep
  // from the execution tools list, but their messages still render. Without
  // the fallback they'd return isCollapsible: false and vanish from the
  // summary line.
  const tool =
    findToolByName(tools, toolName) ??
    findToolByName(getReplPrimitiveTools(), toolName)
  if (!tool?.isSearchOrReadCommand) {
    return {
      isCollapsible: false,
      isSearch: false,
      isRead: false,
      isList: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
      isWrite: false,
    }
  }
  // The tool's isSearchOrReadCommand method handles its own input validation via safeParse,
  // so passing the raw input is safe. The type assertion is necessary because Tool[] uses
  // the default generic which expects { [x: string]: any }, but we receive unknown at runtime.
  const result = tool.isSearchOrReadCommand(
    toolInput as { [x: string]: unknown },
  )
  const isList = result.isList ?? false
  const isCollapsible = result.isSearch || result.isRead || isList
  // Every MCP call is collapsible, search/read or not — it lands in its own
  // "Called <server> N times" category. Under fullscreen mode, non-search/read
  // Bash commands are too, as "Ran N bash commands", instead of breaking the group.
  return {
    isCollapsible:
      isCollapsible ||
      tool.isMcp === true ||
      (isFullscreenEnvEnabled() ? toolName === BASH_TOOL_NAME : false),
    isSearch: result.isSearch,
    isRead: result.isRead,
    isList,
    isMemoryWrite: false,
    isAbsorbedSilently: false,
    isWrite: false,
    ...(tool.isMcp && { mcpServerName: tool.mcpInfo?.serverName }),
    isShell: isFullscreenEnvEnabled()
      ? !isCollapsible && toolName === BASH_TOOL_NAME
      : undefined,
  }
}

/**
 * Check if a tool_use content block is a search/read operation.
 * Returns { isSearch, isRead, … } if it's a collapsible search/read, null otherwise.
 */
export function getSearchOrReadFromContent(
  content: { type: string; name?: string; input?: unknown } | undefined,
  tools: Tools,
): {
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isMemoryWrite: boolean
  isAbsorbedSilently: boolean
  mcpServerName?: string
  isShell?: boolean
  isWrite: boolean
} | null {
  if (content?.type === 'tool_use' && content.name) {
    const info = getToolSearchOrReadInfo(content.name, content.input, tools)
    if (info.isCollapsible) {
      return {
        isSearch: info.isSearch,
        isRead: info.isRead,
        isList: info.isList,
        isMemoryWrite: info.isMemoryWrite,
        isAbsorbedSilently: info.isAbsorbedSilently,
        mcpServerName: info.mcpServerName,
        isShell: info.isShell,
        isWrite: info.isWrite,
      }
    }
  }
  return null
}

/**
 * Checks if a tool is a search/read operation (for backwards compatibility).
 */
export function isToolSearchOrRead(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): boolean {
  return getToolSearchOrReadInfo(toolName, toolInput, tools).isCollapsible
}

/**
 * Get the tool name, input, and search/read info from a message if it's a collapsible tool use.
 * Returns null if the message is not a collapsible tool use.
 */
export function getCollapsibleToolInfo(
  msg: RenderableMessage,
  tools: Tools,
): {
  name: string
  input: unknown
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isMemoryWrite: boolean
  isAbsorbedSilently: boolean
  mcpServerName?: string
  isShell?: boolean
  isWrite: boolean
} | null {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    const info = getSearchOrReadFromContent(content, tools)
    if (info && content?.type === 'tool_use') {
      return { name: content.name, input: content.input, ...info }
    }
  }
  if (msg.type === 'grouped_tool_use') {
    // For grouped tool uses, check the first message's input
    const firstContent = msg.messages[0]?.message.content[0]
    const info = getSearchOrReadFromContent(
      firstContent && 'input' in firstContent
        ? { type: 'tool_use', name: msg.toolName, input: firstContent.input }
        : undefined,
      tools,
    )
    if (info && firstContent?.type === 'tool_use') {
      return { name: msg.toolName, input: firstContent.input, ...info }
    }
  }
  return null
}
