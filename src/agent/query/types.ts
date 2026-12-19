// The query loop's params and the State it carries between iterations, moved out of query.ts.
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import type { AutoCompactTrackingState } from 'src/agent/compact/autoCompact.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import type { SystemPrompt } from 'src/agent/systemPromptType.js'
import type { Message, ToolUseSummaryMessage } from 'src/shared/types/message.js'
import type { QuerySource } from 'src/agent/prompts/querySource.js'
import type { QueryDeps } from 'src/agent/query/deps.js'
import type { Continue } from './transitions.js'

/** What a caller renders for a turn: the three pieces of the prompt-cache prefix. */
export type PromptInputs = {
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
}

export type QueryParams = {
  messages: Message[]
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
  /**
   * Renders the three again, the way the caller rendered them for this turn.
   * The loop calls it after a compaction, whose cleanup cleared the memos
   * behind them. Main-thread callers only: a sub-agent's compaction clears
   * nothing of the kind.
   */
  renderPromptInputs?: () => Promise<PromptInputs>
  canUseTool: CanUseToolFn
  toolUseContext: ToolUseContext
  fallbackModel?: string
  querySource: QuerySource
  maxOutputTokensOverride?: number
  maxTurns?: number
  skipCacheWrite?: boolean
  // API task_budget (output_config.task_budget, beta task-budgets-2026-03-13).
  // Distinct from the tokenBudget +500k auto-continue feature. `total` is the
  // budget for the whole agentic turn; `remaining` is computed per iteration
  // from cumulative API usage. See configureTaskBudgetParams in claude.ts.
  taskBudget?: { total: number }
  deps?: QueryDeps
}

// -- query loop state

// Mutable state carried between loop iterations
export type State = {
  messages: Message[]
  toolUseContext: ToolUseContext
  autoCompactTracking: AutoCompactTrackingState | undefined
  maxOutputTokensRecoveryCount: number
  maxOutputTokensOverride: number | undefined
  pendingToolUseSummary: Promise<ToolUseSummaryMessage | null> | undefined
  stopHookActive: boolean | undefined
  turnCount: number
  // Count of consecutive continuation nudges within the current turn.
  // Capped at MAX_CONTINUATION_NUDGES to prevent infinite nudge loops
  // when the model keeps matching continuation signals without tool calls.
  continuationNudgeCount: number
  // True once the turn re-entered via late LSP diagnostics injection.
  // Cap=1: a second tail-wait in the same turn could re-engage on the model's
  // own fix-attempt diagnostics and loop.
  lateDiagnosticsReentry?: boolean
  // Why the previous iteration continued. Undefined on first iteration.
  // Lets tests assert recovery paths fired without inspecting message contents.
  transition: Continue | undefined
}
