import { feature } from 'bun:bundle'
import { normalizeModelStringForAPI } from 'src/providers/model/model.js'
import { DENIAL_WORKAROUND_GUIDANCE } from 'src/agent/messages/constants.js'
import { jsonStringify } from 'src/platform/slowOperations.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

export function AUTO_REJECT_MESSAGE(toolName: string): string {
  return `Permission to use ${toolName} has been denied. ${DENIAL_WORKAROUND_GUIDANCE}`
}

export function DONT_ASK_REJECT_MESSAGE(toolName: string): string {
  return `Permission to use ${toolName} has been denied because Claudin is running in don't ask mode. ${DENIAL_WORKAROUND_GUIDANCE}`
}

// Prefix used by UI to detect classifier denials and render them concisely
const AUTO_MODE_REJECTION_PREFIX =
  'Permission for this action has been denied. Reason: '

/**
 * Check if a tool result message is a classifier denial.
 * Used by the UI to render a short summary instead of the full message.
 */
export function isClassifierDenial(content: string): boolean {
  return content.startsWith(AUTO_MODE_REJECTION_PREFIX)
}

/**
 * Build a rejection message for auto mode classifier denials.
 * Encourages continuing with other tasks and suggests permission rules.
 *
 * @param reason - The classifier's reason for denying the action
 */
export function buildYoloRejectionMessage(reason: string): string {
  const prefix = AUTO_MODE_REJECTION_PREFIX

  const ruleHint = feature('BASH_CLASSIFIER')
    ? `To allow this type of action in the future, the user can add a permission rule like ` +
      `Bash(prompt: <description of allowed action>) to their settings. ` +
      `At the end of your session, recommend what permission rules to add so you don't get blocked again.`
    : `To allow this type of action in the future, the user can add a Bash permission rule to their settings.`

  return (
    `${prefix}${reason}. ` +
    `If you have other tasks that don't depend on this action, continue working on those. ` +
    `${DENIAL_WORKAROUND_GUIDANCE} ` +
    ruleHint
  )
}

type HookRewrite = NonNullable<ToolUseContext['hookInputRewrite']>

// One side of the note; a hook that rewrote a whole file's content should not
// make the denial carry it twice.
const MAX_REWRITE_NOTE_SIDE_CHARS = 1_000

function noteSide(fields: Record<string, unknown>): string {
  const text = jsonStringify(fields)
  return text.length <= MAX_REWRITE_NOTE_SIDE_CHARS
    ? text
    : `${text.slice(0, MAX_REWRITE_NOTE_SIDE_CHARS)}… [truncated ${text.length - MAX_REWRITE_NOTE_SIDE_CHARS} chars]`
}

/**
 * Append to a refusal of a call a PreToolUse hook rewrote (passthrough
 * `updatedInput`) a note saying so: the agent sees what it sent and what was
 * judged in its place, as the fields that differ, JSON-quoted. Census 12-18:
 * auto mode refused a hook's `rtk` rewrite 8 times, and the model re-sent
 * because nothing said it had not typed `rtk`. Appended, so the prefix
 * `isClassifierDenial` reads still matches; no rewrite, or one that changed no
 * field, returns the message as is.
 */
export function withHookRewriteNote(
  message: string,
  rewrite: HookRewrite | undefined,
  toolName: string,
  judgedInput: Record<string, unknown>,
): string {
  if (!rewrite) return message
  const sent: Record<string, unknown> = {}
  const judged: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(rewrite.originalInput), ...Object.keys(judgedInput)])) {
    if (jsonStringify(rewrite.originalInput[key]) === jsonStringify(judgedInput[key])) continue
    sent[key] = rewrite.originalInput[key]
    judged[key] = judgedInput[key]
  }
  if (Object.keys(sent).length === 0) return message
  return (
    `${message}\n\nNote: a PreToolUse hook in the settings (${rewrite.hookName}) rewrote this ${toolName} call ` +
    `before it was checked. You sent ${noteSide(sent)}; the call judged (and that would have run) has ` +
    `${noteSide(judged)}. Re-sending gets the same rewrite: use another tool, or tell the user the hook is the cause.`
  )
}

/**
 * Build a message for when the auto mode classifier is temporarily unavailable.
 * Tells the agent to wait and retry, and suggests working on other tasks.
 */
export function buildClassifierUnavailableMessage(
  toolName: string,
  classifierModel: string,
): string {
  // classifierModel may carry a UI-only alias suffix (e.g. "[1m]"); strip it so
  // the user sees the real API model ID, not the alias.
  const displayModel = normalizeModelStringForAPI(classifierModel)
  return (
    `${displayModel} is temporarily unavailable, so auto mode cannot determine the safety of ${toolName} right now. ` +
    `Wait briefly and then try this action again. ` +
    `If it keeps failing, continue with other tasks that don't require this action and come back to it later. ` +
    `Note: reading files, searching code, and other read-only operations do not require the classifier and can still be used.`
  )
}
