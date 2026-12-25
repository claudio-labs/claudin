// What `/config` → "Collapse tools" lists, and which of it folds into the collapsed group.
import { normalizeLegacyToolName } from 'src/permissions/permissionRuleParser.js'
import type { GlobalConfig } from 'src/platform/config/config.js'

/**
 * One checkbox each, in display order, with what the folded line says. An id
 * is a kind of action, not a tool name: a `cat` through Bash is a Read and a
 * `grep` a Search, so "Bash" is the commands that are neither. How a call
 * reaches its kind is the lanes' table (collapseReadSearch/lanes.ts).
 */
export const COLLAPSE_TOOLS = [
  { id: 'Read', example: 'Read 3 files' },
  { id: 'Search', example: 'Searched for 2 patterns' },
  { id: 'Bash', example: 'Ran 2 shell commands' },
  { id: 'Git', example: 'Committed 1a2b3c, pushed to main' },
  { id: 'Wait', example: 'Waited for CI on PR 436 · 8m 2s' },
  { id: 'MCP', example: 'Called slack 3 times' },
  { id: 'Edit', example: 'Updated 2 files' },
  { id: 'Write', example: 'Created 1 file' },
  { id: 'Patch', example: 'Updated 4 files' },
  { id: 'Refactor', example: 'Renamed 2 files' },
] as const

export type CollapseToolId = (typeof COLLAPSE_TOOLS)[number]['id']

const COLLAPSE_TOOL_IDS: readonly CollapseToolId[] = COLLAPSE_TOOLS.map(tool => tool.id)

/** What "Collapse edits", the setting this one replaced, could leave out. */
const EDIT_TOOL_IDS = ['Edit', 'Write', 'Patch', 'Refactor'] as const satisfies readonly CollapseToolId[]

type CollapseConfig = Pick<
  GlobalConfig,
  'uncollapsedTools' | 'collapseEditTools' | 'collapseFileWritesEnabled'
>

/**
 * The kinds left out of the group. The keys "Collapse edits" saved are read
 * until the picker's first save drops them: a list of the edit tools that fold
 * (a tool's old name, `Rename`, reads as its new one), and before it a boolean
 * where false meant none.
 */
function uncollapsed(config: CollapseConfig): ReadonlySet<string> {
  if (config.uncollapsedTools) return new Set(config.uncollapsedTools)
  if (config.collapseEditTools) {
    const folded = new Set(config.collapseEditTools.map(normalizeLegacyToolName))
    return new Set(EDIT_TOOL_IDS.filter(id => !folded.has(id)))
  }
  return new Set(config.collapseFileWritesEnabled === false ? EDIT_TOOL_IDS : [])
}

let resolved: { from: CollapseConfig; tools: ReadonlySet<CollapseToolId> } | undefined

/**
 * The kinds that fold: all of them, minus the ones left out. Asked once per
 * tool call of the transcript on every render, so the answer is kept until one
 * of the keys it reads changes.
 */
export function collapsedTools(config: CollapseConfig): ReadonlySet<CollapseToolId> {
  const { uncollapsedTools, collapseEditTools, collapseFileWritesEnabled } = config
  if (
    resolved === undefined ||
    resolved.from.uncollapsedTools !== uncollapsedTools ||
    resolved.from.collapseEditTools !== collapseEditTools ||
    resolved.from.collapseFileWritesEnabled !== collapseFileWritesEnabled
  ) {
    const from = { uncollapsedTools, collapseEditTools, collapseFileWritesEnabled }
    const out = uncollapsed(from)
    resolved = { from, tools: new Set(COLLAPSE_TOOL_IDS.filter(id => !out.has(id))) }
  }
  return resolved.tools
}

/** The value column of the /config row: `all`, `none`, or whichever list is shorter. */
export function formatCollapsedTools(tools: ReadonlySet<CollapseToolId>): string {
  const folded = COLLAPSE_TOOL_IDS.filter(id => tools.has(id))
  const out = COLLAPSE_TOOL_IDS.filter(id => !tools.has(id))
  if (out.length === 0) return 'all'
  if (folded.length === 0) return 'none'
  return out.length <= folded.length ? `all but ${out.join(', ')}` : folded.join(', ')
}
