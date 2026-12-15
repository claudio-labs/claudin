// The notes appended to a tool_result (repeated-failure hint, tool advice), moved out of toolExecution.ts.
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { findToolByName, type Tool, type ToolAdvice, type ToolUseContext } from 'src/tools/Tool.js'
import { isReadAdviceMoot } from 'src/tools/BashTool/redirectLanes.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { hasListedCallForm, TOOL_SEARCH_TOOL_NAME } from 'src/tools/ToolSearchTool/prompt.js'
import type { Message } from 'src/shared/types/message.js'
import { logError } from 'src/shared/log.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { countIdenticalFailures, REPEATED_ERROR_THRESHOLD } from 'src/memory/extract/loopDetector.js'
import { isUnloadedDeferredTool } from 'src/agent/tools/toolSearch.js'

/**
 * Just-in-time nudge for a model that keeps re-issuing a call which keeps
 * failing. Appended to the errored tool_result itself once the same (tool,
 * canonical input) has failed REPEATED_ERROR_THRESHOLD times in the active
 * task.
 */
function renderRepeatedFailureHint(
  toolName: string,
  failures: number,
): string {
  return `\n\n<system-reminder>\nThis exact ${toolName} call has now failed ${failures} times in a row with the same input — repeating it will fail the same way. Do not re-issue it unchanged: correct the input, verify your assumption with a different tool, or change approach.\n</system-reminder>`
}

/**
 * Appends the repeated-failure hint when this errored result completes a
 * streak of identical failures. Interrupts/cancels/denials never qualify —
 * they are user actions, not a failing approach (loopDetector's
 * USER_CONTROL_SENTINELS enforces the same rule on the counting side).
 */
export function withRepeatedFailureHint(
  content: string,
  toolName: string,
  input: unknown,
  toolUseContext: ToolUseContext,
  isInterrupt = false,
): string {
  if (isInterrupt) return content
  // Default on, like the bash output filter. It has a toggle because it
  // changes model-facing bytes for EVERY tool, not just the one whose branch
  // shipped it — a user who never touches the Read clip-pin should still be
  // able to turn this off. Surfaced to users as /config → "Repeated-failure
  // hint"; `repeatedFailureHintEnabled: false` in the global config is the same
  // switch. Not listed in AGENTS.md — that file describes the repo, and every
  // other harness that reads it has no such behavior to honor.
  if (getGlobalConfig().repeatedFailureHintEnabled === false) return content
  const messages = toolUseContext.messages
  if (!Array.isArray(messages)) return content
  // countIdenticalFailures only sees results already in the transcript; the
  // one being built right now is the next in the streak.
  //
  // The scan walks up to MAX_SCAN_MESSAGES and canonicalizes every tool_use
  // input in the window — including whole file bodies from Write/Edit — so a
  // batch of N failing tools in one turn would do N full walks synchronously
  // on the render thread. The threshold check is cheap and almost always
  // false, so the walk is memoized on the transcript itself — array identity
  // plus length, since it is appended in place (collectFailureStatsMemoized
  // in loopDetector) — and all N failing tools in a turn share one walk.
  const failures = countIdenticalFailures(messages, toolName, input) + 1
  if (failures < REPEATED_ERROR_THRESHOLD) return content
  return content + renderRepeatedFailureHint(toolName, failures)
}

/** A tool's advice for this call, fail-open: a throwing or rejecting `advise` must not cost the call. */
export async function askToolAdvice(
  tool: Tool,
  input: unknown,
  toolUseContext: ToolUseContext,
): Promise<ToolAdvice | null> {
  if (!tool.advise) return null
  if (isEnvTruthy(process.env.CLAUDIN_DISABLE_TOOL_REMINDERS)) return null
  try {
    return await tool.advise(input as never, toolUseContext)
  } catch (e) {
    logError(e)
    return null
  }
}

/**
 * The advice as the reminder appended to a result. When the tool it points at
 * is deferred and not loaded in this conversation, the note also names the
 * ToolSearch call that loads it — without that line a model that decides to
 * switch would call a tool it has no schema for. A tool the listing gives a
 * call form needs no load, so it gets no such line.
 */
export function renderToolAdvice(
  advice: ToolAdvice,
  tools: readonly Tool[],
  messages: Message[],
): string {
  const target = advice.suggests ? findToolByName(tools, advice.suggests) : undefined
  const load =
    target && isUnloadedDeferredTool(target, tools, messages) && !hasListedCallForm(target)
      ? ` ${target.name} is deferred: load it first with ${TOOL_SEARCH_TOOL_NAME} "select:${target.name}".`
      : ''
  return `\n\n<system-reminder>\n${advice.message}${load}\n</system-reminder>`
}

export function withToolAdvice(block: ToolResultBlockParam, note: string | null): ToolResultBlockParam {
  if (!note) return block
  if (typeof block.content === 'string') return { ...block, content: block.content + note }
  if (Array.isArray(block.content)) {
    return { ...block, content: [...block.content, { type: 'text', text: note.trimStart() }] }
  }
  return { ...block, content: note.trimStart() }
}

/**
 * The advice note a successful result carries. A Bash `cat` whose every file
 * the read credit counted (`creditedFiles`, BashTool/creditShownFiles.ts)
 * keeps no note sending the model to Read them: it would only read again what
 * it holds (redirectLanes.ts, `isReadAdviceMoot`). The same for a `sed -n`
 * slice it counted (`creditedRanges`).
 */
export function adviceNoteAfterCall(
  tool: Pick<Tool, 'name'>,
  input: unknown,
  output: unknown,
  note: string | null,
): string | null {
  if (note === null || tool.name !== BASH_TOOL_NAME) return note
  const command = (input as { command?: unknown } | null)?.command
  const out = output as { creditedFiles?: unknown; creditedRanges?: unknown } | null
  const credited = out?.creditedFiles
  const sliced = out?.creditedRanges
  if (typeof command !== 'string' || (!Array.isArray(credited) && !Array.isArray(sliced))) return note
  const paths = Array.isArray(credited) ? credited.filter((path): path is string => typeof path === 'string') : []
  const ranges = Array.isArray(sliced) ? sliced.filter(isCreditedRange) : []
  return isReadAdviceMoot(command, getCwd(), paths, ranges) ? null : note
}

function isCreditedRange(value: unknown): value is { path: string; offset: number; limit: number } {
  if (typeof value !== 'object' || value === null) return false
  const range = value as Record<string, unknown>
  return typeof range.path === 'string' && Number.isInteger(range.offset) && Number.isInteger(range.limit)
}
