import { APPLY_PATCH_TOOL_NAME } from 'src/tools/ApplyPatchTool/prompt.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { normalizeLegacyToolName } from 'src/permissions/permissionRuleParser.js'
import type { GlobalConfig } from 'src/platform/config/config.js'

/**
 * The edit tools a user can fold into the collapsed group, in the order
 * `/config` → "Collapse edits" lists them. These are the tools
 * `getWriteTargets` in collapseReadSearch.ts knows how to name.
 */
export const COLLAPSIBLE_EDIT_TOOLS: readonly string[] = [
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
  APPLY_PATCH_TOOL_NAME,
  REFACTOR_TOOL_NAME,
]

/**
 * The edit tools whose calls fold into the collapsed group. The list wins;
 * without one, the legacy boolean `collapseFileWritesEnabled: false` means
 * none, and nothing stored means all of them. A name the list does not know
 * (a hand edit, a tool since removed) is dropped here, on read; a tool's old
 * name (`Rename`, saved before it became Refactor) reads as its new one.
 */
export function collapsedEditTools(
  config: Pick<GlobalConfig, 'collapseEditTools' | 'collapseFileWritesEnabled'>,
): ReadonlySet<string> {
  if (config.collapseEditTools) {
    const picked = new Set(config.collapseEditTools.map(normalizeLegacyToolName))
    return new Set(COLLAPSIBLE_EDIT_TOOLS.filter(name => picked.has(name)))
  }
  if (config.collapseFileWritesEnabled === false) {
    return new Set()
  }
  return new Set(COLLAPSIBLE_EDIT_TOOLS)
}

/** The value column of the /config row: `all`, `none`, or the names in list order. */
export function formatCollapsedEditTools(tools: ReadonlySet<string>): string {
  const names = COLLAPSIBLE_EDIT_TOOLS.filter(name => tools.has(name))
  if (names.length === 0) return 'none'
  if (names.length === COLLAPSIBLE_EDIT_TOOLS.length) return 'all'
  return names.join(', ')
}
