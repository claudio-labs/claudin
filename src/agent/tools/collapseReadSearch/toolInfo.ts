// What a sub-agent's progress line asks about one tool use — is it a search, a read or a write —
// answered from its lane, whatever `/config` folds in the transcript; moved from collapseReadSearch.ts.
import type { Tools } from 'src/tools/Tool.js'
import { isWriteLane, laneFor } from 'src/agent/tools/collapseReadSearch/lanes.js'

type SearchOrReadResult = {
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
  // read it is.
  const own = found?.tool?.isSearchOrReadCommand?.(toolInput as { [x: string]: unknown })
  return {
    isSearch: own?.isSearch ?? false,
    isRead: own?.isRead ?? false,
    isWrite: found !== null && isWriteLane(found.lane),
  }
}

/** The same for a content block; null when it is no tool use. */
export function getSearchOrReadFromContent(
  content: { type: string; name?: string; input?: unknown } | undefined,
  tools: Tools,
): SearchOrReadResult | null {
  if (content?.type !== 'tool_use' || !content.name) return null
  return getToolSearchOrReadInfo(content.name, content.input, tools)
}
