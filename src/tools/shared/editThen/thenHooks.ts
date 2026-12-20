/**
 * A chained command to the lifecycle hooks: the Bash call it stands for.
 *
 * `then` and Git's `checks` run inside another tool's call, and the harness
 * dispatches hooks for that call's own tool only (toolExecution.ts). Each
 * command gets them here instead, at the moment it runs — after the edit, the
 * tree a separate Bash call would have seen — through the same dispatchers
 * (toolHooks.ts), as a call of Bash with `{ command }`:
 *
 * - PreToolUse. A deny, an ask or a hook that fails keeps the command from
 *   running, and that is a check that did not pass (`blocked`). A chained
 *   command never opens a dialog, so an ask is not run either. A rewrite
 *   (`updatedInput`, the rtk hook) runs only if the permission engine allows
 *   the rewritten command without a dialog; in auto mode the classifier
 *   judges it, told the hook wrote it (`hookInputRewrite`). With no verdict
 *   from a hook, `gate` decides, as it does with no hook (editThen.ts); a
 *   hook's allow stands for it, as it does for a Bash call.
 * - The command runs.
 * - PostToolUse with what Bash returned, or PostToolUseFailure with what it
 *   threw.
 *
 * The hooks' messages go back to the caller, which returns them as the call's
 * newMessages, where a stop reaches the loop (query.ts); a hook that stops the
 * turn stops the chain too. Loaded only when a hook would see a Bash call
 * (editThen.ts), so with none the chain runs as it always did.
 */
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import { formatError } from 'src/agent/tools/toolErrors.js'
import { runPostToolUseFailureHooks, runPostToolUseHooks, runPreToolUseHooks } from 'src/agent/tools/toolHooks.js'
import { AbortError } from 'src/shared/errors.js'
import type { AttachmentMessage } from 'src/shared/types/message.js'
import type { PermissionDecision, PermissionResult } from 'src/shared/types/permissions.js'
import type { Tool, ToolUseContext } from 'src/tools/Tool.js'
import type { ThenRun } from 'src/tools/shared/editThen/editThenShape.js'

/** What one command did: its exit code and output, and what Bash returned or threw, for the hooks after it. */
export type CommandOutcome = {
  exitCode: number | null
  output: string
  /** What Bash returned — PostToolUse's `tool_response`. */
  data?: unknown
  /** What Bash threw — PostToolUseFailure's `error`. */
  error?: unknown
}

type HookedRun = {
  run: ThenRun
  /** The hooks' messages, for the call's newMessages. */
  messages: AttachmentMessage[]
  /** A hook stopped the turn: nothing after this command runs. */
  stopsTurn: boolean
}

export async function runWithBashHooks(
  command: string,
  context: ToolUseContext,
  bash: Tool,
  execute: (command: string) => Promise<CommandOutcome>,
  judgeRewrite: (command: string, original: string) => Promise<PermissionDecision>,
  gate: (command: string) => Promise<string | null>,
): Promise<HookedRun> {
  const toolUseID = context.toolUseId ?? 'then'
  const messages: AttachmentMessage[] = []
  let verdict: PermissionResult | undefined
  let rewrite: Record<string, unknown> | undefined
  let preventContinuation = false
  let stopReason: string | undefined
  let hookFailed = false
  for await (const event of runPreToolUseHooks(context, bash, { command }, toolUseID, '', undefined, undefined, undefined)) {
    if (event.type === 'stop') {
      hookFailed = true
      break
    }
    if (event.type === 'message' || event.type === 'additionalContext') {
      if (event.message.message.type !== 'progress') messages.push(event.message.message)
    } else if (event.type === 'hookPermissionResult') {
      verdict = event.hookPermissionResult
    } else if (event.type === 'hookUpdatedInput') {
      rewrite = event.updatedInput
    } else if (event.type === 'preventContinuation') {
      preventContinuation = event.shouldPreventContinuation
    } else if (event.type === 'stopReason') {
      stopReason = event.stopReason
    }
  }
  // Last, as toolExecution.ts adds it after the call's own messages.
  const finish = (run: ThenRun, stopsTurn: boolean): HookedRun => ({
    run,
    messages: preventContinuation
      ? [
          ...messages,
          createAttachmentMessage({
            type: 'hook_stopped_continuation',
            message: stopReason || 'Execution stopped by hook',
            hookName: `PreToolUse:${bash.name}`,
            toolUseID,
            hookEvent: 'PreToolUse',
          }),
        ]
      : messages,
    stopsTurn: stopsTurn || preventContinuation,
  })
  const blocked = (why: string): HookedRun =>
    finish({ command, ran: false, exitCode: null, output: '', blocked: true, notRun: why }, false)

  if (hookFailed) return blocked('a PreToolUse hook failed, or the call was interrupted')
  if (verdict?.behavior === 'deny') return blocked(`a PreToolUse hook denied it (${verdict.message})`)
  if (verdict?.behavior === 'ask') {
    return blocked('a PreToolUse hook asks to approve it, and a chained command never opens a dialog')
  }
  // An allow that carries an input replaces the passthrough one, as in toolExecution.ts.
  const updated = (verdict?.behavior === 'allow' ? verdict.updatedInput : undefined) ?? rewrite
  const ran = updated === undefined ? command : updated.command
  if (typeof ran !== 'string') return blocked('a PreToolUse hook rewrote it into an input with no command')
  if (ran !== command) {
    const decision = await judgeRewrite(ran, command)
    if (decision.behavior !== 'allow') {
      return blocked(`a PreToolUse hook rewrote it to \`${ran}\`, which is not allowed here${decision.message ? ` (${decision.message})` : ''}`)
    }
  } else if (verdict?.behavior !== 'allow') {
    const why = await gate(command)
    if (why !== null) return blocked(why)
  }

  const outcome = await execute(ran)
  const after =
    outcome.error === undefined
      ? runPostToolUseHooks(context, bash, toolUseID, '', { command: ran }, outcome.data, undefined, undefined, undefined)
      : runPostToolUseFailureHooks(
          context,
          bash,
          toolUseID,
          '',
          { command: ran },
          formatError(outcome.error),
          outcome.error instanceof AbortError,
          undefined,
          undefined,
          undefined,
        )
  let stopsTurn = false
  for await (const result of after) {
    if (!('message' in result) || result.message.type === 'progress') continue
    messages.push(result.message)
    if (result.message.type === 'attachment' && result.message.attachment.type === 'hook_stopped_continuation') {
      stopsTurn = true
    }
  }
  return finish(
    {
      command,
      ran: true,
      exitCode: outcome.exitCode,
      output: outcome.output,
      ...(ran !== command && { rewrittenTo: ran }),
    },
    stopsTurn,
  )
}
