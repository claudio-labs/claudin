// Import tool progress types from centralized location to break import cycles
import type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  SkillToolProgress,
  TaskOutputProgress,
  WebSearchProgress,
} from 'src/shared/types/tools.js'

// Re-export progress types for backwards compatibility
export type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  SkillToolProgress,
  TaskOutputProgress,
  WebSearchProgress,
}

export type {
  QueryChainTracking,
  ResolvedInput,
  SetToolJSXFn,
  ToolAdvice,
  ToolInputJSONSchema,
  ToolPermissionContext,
  ToolPermissionRulesBySource,
  ToolUseContext,
  ValidationResult,
} from 'src/tools/toolUseContext.js'
export { getEmptyToolPermissionContext } from 'src/tools/toolUseContext.js'
export type {
  AnyObject,
  HookUnitResult,
  HookUnits,
  Progress,
  ToolCallProgress,
  ToolProgress,
  ToolProgressData,
  ToolResult,
} from 'src/tools/toolResult.js'
export { filterToolProgressMessages } from 'src/tools/toolResult.js'
export type { Tool, Tools } from 'src/tools/toolContract.js'
export { findToolByName, toolMatchesName } from 'src/tools/toolContract.js'
export type {
  BuiltTool,
  DefaultableToolKeys,
  ToolDef,
  ToolDefaults,
} from 'src/tools/toolDef.js'
export { buildTool } from 'src/tools/toolDef.js'
