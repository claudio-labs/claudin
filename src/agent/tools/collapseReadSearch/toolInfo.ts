// What callers outside the group ask about one tool use — does it fold, and is it a search, a read or a
// write — answered from its lane; moved from collapseReadSearch.ts.
import type { Tools } from 'src/tools/Tool.js'
import { isWriteLane, laneFor } from 'src/agent/tools/collapseReadSearch/lanes.js'

/**
 * Result of checking if a tool use is a search or read operation.
 */
export type SearchOrReadResult = {
  isCollapsible: boolean
  isSearch: boolean
  isRead: boolean
  /** True for Write/Edit/Patch/Refactor outside the memory dir */
  isWrite: boolean
}

export function getToolSearchOrReadInfo(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): SearchOrReadResult {
  const found = laneFor(toolName, toolInput, tools)
  // An MCP call folds under its server, and still reads as the search or the
  // read it is in a sub-agent's progress line.
  const own = found?.tool?.isSearchOrReadCommand?.(toolInput as { [x: string]: unknown })
  return {
    isCollapsible: found !== null,
    isSearch: own?.isSearch ?? false,
    isRead: own?.isRead ?? false,
    isWrite: found !== null && isWriteLane(found.lane),
  }
}

/**
 * Check if a tool_use content block is a search/read operation.
 * Returns { isSearch, isRead, … } if it folds into a group, null otherwise.
 */
export function getSearchOrReadFromContent(
  content: { type: string; name?: string; input?: unknown } | undefined,
  tools: Tools,
): SearchOrReadResult | null {
  if (content?.type !== 'tool_use' || !content.name) return null
  const info = getToolSearchOrReadInfo(content.name, content.input, tools)
  return info.isCollapsible ? info : null
}
