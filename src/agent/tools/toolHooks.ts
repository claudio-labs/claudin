import type z from 'zod/v4'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import type {
  AnyObject,
  HookUnitResult,
  HookUnits,
  Tool,
  ToolUseContext,
} from 'src/tools/Tool.js'
import type { HookProgress } from 'src/shared/types/hooks.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  ProgressMessage,
} from 'src/shared/types/message.js'
import type { PermissionDecision } from 'src/shared/types/permissions.js'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { logForDebugging } from 'src/shared/debug.js'
import {
  executePostToolHooks,
  executePostToolUseFailureHooks,
  executePreToolHooks,
  getPreToolHookBlockingMessage,
} from 'src/platform/lifecycleHooks/hooks.js'
import { logError } from 'src/shared/log.js'
import { all } from 'src/shared/generators.js'
import {
  foldPreToolUseUnits,
  tagUnit,
  UNIT_HOOK_CONCURRENCY,
} from 'src/platform/lifecycleHooks/hookUnits.js'
import {
  getRuleBehaviorDescription,
  type PermissionDecisionReason,
  type PermissionResult,
} from 'src/permissions/PermissionResult.js'
import { checkRuleBasedPermissions } from 'src/permissions/permissions.js'
import { formatError } from 'src/agent/tools/toolErrors.js'
import { getAutoFixConfig } from 'src/agent/autoFix/autoFixConfig.js'
import { shouldRunAutoFix, buildAutoFixContext } from 'src/agent/autoFix/autoFixHook.js'
import { runAutoFixCheck } from 'src/agent/autoFix/autoFixRunner.js'

// Track auto-fix retry count per query chain to enforce maxRetries cap.
// Key: queryChainId (or 'default'), Value: number of auto-fix attempts used.
const autoFixRetryCount = new Map<string, number>()
import { isMcpTool } from 'src/mcp/mcpStringUtils.js'
import type { McpServerType, MessageUpdateLazy } from 'src/agent/tools/toolExecution.js'

export type PostToolUseHooksResult<Output> =
  | MessageUpdateLazy<AttachmentMessage | ProgressMessage<HookProgress>>
  | { updatedMCPToolOutput: Output }

export async function* runPostToolUseHooks<Input extends AnyObject, Output>(
  toolUseContext: ToolUseContext,
  tool: Tool<Input, Output>,
  toolUseID: string,
  messageId: string,
  toolInput: Record<string, unknown>,
  toolResponse: Output,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: string | undefined,
): AsyncGenerator<PostToolUseHooksResult<Output>> {
  const postToolStartTime = Date.now()
  try {
    const appState = toolUseContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode

    let toolOutput = toolResponse
    for await (const result of executePostToolHooks(
      tool.name,
      toolUseID,
      toolInput,
      toolOutput,
      toolUseContext,
      permissionMode,
      toolUseContext.abortController.signal,
    )) {
      try {
        // Check if we were aborted during hook execution
        // IMPORTANT: We emit a cancelled event per hook
        if (
          result.message?.type === 'attachment' &&
          result.message.attachment.type === 'hook_cancelled'
        ) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_cancelled',
              hookName: `PostToolUse:${tool.name}`,
              toolUseID,
              hookEvent: 'PostToolUse',
            }),
          }
          continue
        }

        // For JSON {decision:"block"} hooks, executeHooks yields two results:
        // {blockingError} and {message: hook_blocking_error attachment}. The
        // blockingError path below creates that same attachment, so skip it
        // here to avoid displaying the block reason twice (#31301). The
        // exit-code-2 path only yields {blockingError}, so it's unaffected.
        if (
          result.message &&
          !(
            result.message.type === 'attachment' &&
            result.message.attachment.type === 'hook_blocking_error'
          )
        ) {
          yield {
            message: result.message as
              | AttachmentMessage
              | ProgressMessage<HookProgress>,
          }
        }

        if (result.blockingError) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_blocking_error',
              hookName: `PostToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUse',
              blockingError: result.blockingError,
            }),
          }
        }

        // If hook indicated to prevent continuation, yield a stop reason message
        if (result.preventContinuation) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_stopped_continuation',
              message:
                result.stopReason || 'Execution stopped by PostToolUse hook',
              hookName: `PostToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUse',
            }),
          }
          return
        }

        // If hooks provided additional context, add it as a message
        if (result.additionalContexts && result.additionalContexts.length > 0) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_additional_context',
              content: result.additionalContexts,
              hookName: `PostToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUse',
            }),
          }
        }

        // If hooks provided updatedMCPToolOutput, yield it if this is an MCP tool
        if (result.updatedMCPToolOutput && isMcpTool(tool)) {
          toolOutput = result.updatedMCPToolOutput as Output
          yield {
            updatedMCPToolOutput: toolOutput,
          }
        }
      } catch (error) {
        const postToolDurationMs = Date.now() - postToolStartTime
        yield {
          message: createAttachmentMessage({
            type: 'hook_error_during_execution',
            content: formatError(error),
            hookName: `PostToolUse:${tool.name}`,
            toolUseID: toolUseID,
            hookEvent: 'PostToolUse',
          }),
        }
      }
    }

    // Auto-fix: run lint/test if configured for this tool
    const autoFixSettings = toolUseContext.getAppState().settings
    const autoFixConfig = getAutoFixConfig(
      autoFixSettings && typeof autoFixSettings === 'object' && 'autoFix' in autoFixSettings
        ? (autoFixSettings as Record<string, unknown>).autoFix
        : undefined,
    )
    if (shouldRunAutoFix(tool.name, autoFixConfig) && autoFixConfig) {
      // Enforce maxRetries cap to prevent unbounded auto-fix loops.
      // Uses queryChainId to scope the counter to the current conversation turn.
      const chainKey = (toolUseContext.queryTracking?.chainId as string) ?? 'default'
      const currentRetries = autoFixRetryCount.get(chainKey) ?? 0

      if (currentRetries >= autoFixConfig.maxRetries) {
        // Max retries reached — skip auto-fix and let the user know
        yield {
          message: createAttachmentMessage({
            type: 'hook_additional_context',
            content: [
              `<auto_fix_feedback>\nAUTO-FIX: Maximum retry limit (${autoFixConfig.maxRetries}) reached. ` +
              `Skipping further auto-fix attempts. Please review the errors manually.\n</auto_fix_feedback>`,
            ],
            hookName: `AutoFix:${tool.name}`,
            toolUseID,
            hookEvent: 'PostToolUse',
          }),
        }
      } else {
        try {
          const cwd = getCwd()
          const autoFixResult = await runAutoFixCheck({
            lint: autoFixConfig.lint,
            test: autoFixConfig.test,
            timeout: autoFixConfig.timeout,
            cwd,
            signal: toolUseContext.abortController.signal,
          })
          const autoFixContext = buildAutoFixContext(autoFixResult)
          if (autoFixContext) {
            autoFixRetryCount.set(chainKey, currentRetries + 1)
            yield {
              message: createAttachmentMessage({
                type: 'hook_additional_context',
                content: [autoFixContext],
                hookName: `AutoFix:${tool.name}`,
                toolUseID,
                hookEvent: 'PostToolUse',
              }),
            }
          } else {
            // Lint/test passed — reset the retry counter for this chain
            autoFixRetryCount.delete(chainKey)
          }
        } catch (autoFixError) {
          logError(autoFixError)
        }
      }
    }
  } catch (error) {
    logError(error)
  }
}

export async function* runPostToolUseFailureHooks<Input extends AnyObject>(
  toolUseContext: ToolUseContext,
  tool: Tool<Input, unknown>,
  toolUseID: string,
  messageId: string,
  processedInput: z.infer<Input>,
  error: string,
  isInterrupt: boolean | undefined,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: string | undefined,
): AsyncGenerator<
  MessageUpdateLazy<AttachmentMessage | ProgressMessage<HookProgress>>
> {
  const postToolStartTime = Date.now()
  try {
    const appState = toolUseContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode

    for await (const result of executePostToolUseFailureHooks(
      tool.name,
      toolUseID,
      processedInput,
      error,
      toolUseContext,
      isInterrupt,
      permissionMode,
      toolUseContext.abortController.signal,
      undefined,
    )) {
      try {
        // Check if we were aborted during hook execution
        if (
          result.message?.type === 'attachment' &&
          result.message.attachment.type === 'hook_cancelled'
        ) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_cancelled',
              hookName: `PostToolUseFailure:${tool.name}`,
              toolUseID,
              hookEvent: 'PostToolUseFailure',
            }),
          }
          continue
        }

        // Skip hook_blocking_error in result.message — blockingError path
        // below creates the same attachment (see #31301 / PostToolUse above).
        if (
          result.message &&
          !(
            result.message.type === 'attachment' &&
            result.message.attachment.type === 'hook_blocking_error'
          )
        ) {
          yield {
            message: result.message as
              | AttachmentMessage
              | ProgressMessage<HookProgress>,
          }
        }

        if (result.blockingError) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_blocking_error',
              hookName: `PostToolUseFailure:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUseFailure',
              blockingError: result.blockingError,
            }),
          }
        }

        // If hooks provided additional context, add it as a message
        if (result.additionalContexts && result.additionalContexts.length > 0) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_additional_context',
              content: result.additionalContexts,
              hookName: `PostToolUseFailure:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUseFailure',
            }),
          }
        }
      } catch (hookError) {
        const postToolDurationMs = Date.now() - postToolStartTime
        yield {
          message: createAttachmentMessage({
            type: 'hook_error_during_execution',
            content: formatError(hookError),
            hookName: `PostToolUseFailure:${tool.name}`,
            toolUseID: toolUseID,
            hookEvent: 'PostToolUseFailure',
          }),
        }
      }
    }
  } catch (outerError) {
    logError(outerError)
  }
}

/**
 * Resolve a PreToolUse hook's permission result into a final PermissionDecision.
 *
 * Encapsulates the invariant that hook 'allow' does NOT bypass settings.json
 * deny/ask rules — checkRuleBasedPermissions still applies (inc-4788 analog).
 * Also handles the requiresUserInteraction/requireCanUseTool guards and the
 * 'ask' forceDecision passthrough.
 *
 * Shared by toolExecution.ts (main query loop) and REPLTool/toolWrappers.ts
 * (REPL inner calls) so the permission semantics stay in lockstep.
 */
export async function resolveHookPermissionDecision(
  hookPermissionResult: PermissionResult | undefined,
  tool: Tool,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  toolUseID: string,
): Promise<{
  decision: PermissionDecision
  input: Record<string, unknown>
}> {
  const requiresInteraction = tool.requiresUserInteraction?.()
  const requireCanUseTool = toolUseContext.requireCanUseTool

  if (hookPermissionResult?.behavior === 'allow') {
    const hookInput = hookPermissionResult.updatedInput ?? input

    // Hook provided updatedInput for an interactive tool — the hook IS the
    // user interaction (e.g. headless wrapper that collected AskUserQuestion
    // answers). Treat as non-interactive for the rule-check path.
    const interactionSatisfied =
      requiresInteraction && hookPermissionResult.updatedInput !== undefined

    if ((requiresInteraction && !interactionSatisfied) || requireCanUseTool) {
      logForDebugging(
        `Hook approved tool use for ${tool.name}, but canUseTool is required`,
      )
      return {
        decision: await canUseTool(
          tool,
          hookInput,
          toolUseContext,
          assistantMessage,
          toolUseID,
        ),
        input: hookInput,
      }
    }

    // Hook allow skips the interactive prompt, but deny/ask rules still apply.
    const ruleCheck = await checkRuleBasedPermissions(
      tool,
      hookInput,
      toolUseContext,
    )
    if (ruleCheck === null) {
      logForDebugging(
        interactionSatisfied
          ? `Hook satisfied user interaction for ${tool.name} via updatedInput`
          : `Hook approved tool use for ${tool.name}, bypassing permission prompt`,
      )
      return { decision: hookPermissionResult, input: hookInput }
    }
    if (ruleCheck.behavior === 'deny') {
      logForDebugging(
        `Hook approved tool use for ${tool.name}, but deny rule overrides: ${ruleCheck.message}`,
      )
      return { decision: ruleCheck, input: hookInput }
    }
    // ask rule — dialog required despite hook approval
    logForDebugging(
      `Hook approved tool use for ${tool.name}, but ask rule requires prompt`,
    )
    return {
      decision: await canUseTool(
        tool,
        hookInput,
        toolUseContext,
        assistantMessage,
        toolUseID,
      ),
      input: hookInput,
    }
  }

  if (hookPermissionResult?.behavior === 'deny') {
    logForDebugging(`Hook denied tool use for ${tool.name}`)
    return { decision: hookPermissionResult, input }
  }

  // No hook decision or 'ask' — normal permission flow, possibly with
  // forceDecision so the dialog shows the hook's ask message.
  const forceDecision =
    hookPermissionResult?.behavior === 'ask' ? hookPermissionResult : undefined
  const askInput =
    hookPermissionResult?.behavior === 'ask' &&
    hookPermissionResult.updatedInput
      ? hookPermissionResult.updatedInput
      : input
  return {
    decision: await canUseTool(
      tool,
      askInput,
      toolUseContext,
      assistantMessage,
      toolUseID,
      forceDecision,
    ),
    input: askInput,
  }
}

/** One step of a call's PreToolUse outcome, as the loop in toolExecution.ts takes it. */
type PreToolUseHookEvent =
  | {
      type: 'message'
      message: MessageUpdateLazy<
        AttachmentMessage | ProgressMessage<HookProgress>
      >
    }
  | { type: 'hookPermissionResult'; hookPermissionResult: PermissionResult }
  | { type: 'hookUpdatedInput'; updatedInput: Record<string, unknown> }
  | { type: 'preventContinuation'; shouldPreventContinuation: boolean }
  | { type: 'stopReason'; stopReason: string }
  | {
      type: 'additionalContext'
      message: MessageUpdateLazy<AttachmentMessage>
    }
  // stop execution
  | { type: 'stop' }

export async function* runPreToolUseHooks(
  toolUseContext: ToolUseContext,
  tool: Tool,
  processedInput: Record<string, unknown>,
  toolUseID: string,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: string | undefined,
): AsyncGenerator<PreToolUseHookEvent> {
  const hookStartTime = Date.now()
  try {
    const appState = toolUseContext.getAppState()

    for await (const result of executePreToolHooks(
      tool.name,
      toolUseID,
      processedInput,
      toolUseContext,
      appState.toolPermissionContext.mode,
      toolUseContext.abortController.signal,
      undefined, // timeoutMs - use default
      toolUseContext.requestPrompt,
      tool.getToolUseSummary?.(processedInput),
    )) {
      try {
        if (result.message) {
          yield {
            type: 'message',
            message: {
              message: result.message as
                | AttachmentMessage
                | ProgressMessage<HookProgress>,
            },
          }
        }
        if (result.blockingError) {
          const denialMessage = getPreToolHookBlockingMessage(
            `PreToolUse:${tool.name}`,
            result.blockingError,
          )
          yield {
            type: 'hookPermissionResult',
            hookPermissionResult: {
              behavior: 'deny',
              message: denialMessage,
              decisionReason: {
                type: 'hook',
                hookName: `PreToolUse:${tool.name}`,
                reason: denialMessage,
              },
            },
          }
        }
        // Check if hook wants to prevent continuation
        if (result.preventContinuation) {
          yield {
            type: 'preventContinuation',
            shouldPreventContinuation: true,
          }
          if (result.stopReason) {
            yield { type: 'stopReason', stopReason: result.stopReason }
          }
        }
        // Check for hook-defined permission behavior
        if (result.permissionBehavior !== undefined) {
          logForDebugging(
            `Hook result has permissionBehavior=${result.permissionBehavior}`,
          )
          const decisionReason: PermissionDecisionReason = {
            type: 'hook',
            hookName: `PreToolUse:${tool.name}`,
            hookSource: result.hookSource,
            reason: result.hookPermissionDecisionReason,
          }
          if (result.permissionBehavior === 'allow') {
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult: {
                behavior: 'allow',
                updatedInput: result.updatedInput,
                decisionReason,
              },
            }
          } else if (result.permissionBehavior === 'ask') {
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult: {
                behavior: 'ask',
                updatedInput: result.updatedInput,
                message:
                  result.hookPermissionDecisionReason ||
                  `Hook PreToolUse:${tool.name} ${getRuleBehaviorDescription(result.permissionBehavior)} this tool`,
                decisionReason,
              },
            }
          } else {
            // deny - updatedInput is irrelevant since tool won't run
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult: {
                behavior: result.permissionBehavior,
                message:
                  result.hookPermissionDecisionReason ||
                  `Hook PreToolUse:${tool.name} ${getRuleBehaviorDescription(result.permissionBehavior)} this tool`,
                decisionReason,
              },
            }
          }
        }

        // Yield updatedInput for passthrough case (no permission decision)
        // This allows hooks to modify input while letting normal permission flow continue
        if (result.updatedInput && result.permissionBehavior === undefined) {
          yield {
            type: 'hookUpdatedInput',
            updatedInput: result.updatedInput,
          }
        }

        // If hooks provided additional context, add it as a message
        if (result.additionalContexts && result.additionalContexts.length > 0) {
          yield {
            type: 'additionalContext',
            message: {
              message: createAttachmentMessage({
                type: 'hook_additional_context',
                content: result.additionalContexts,
                hookName: `PreToolUse:${tool.name}`,
                toolUseID,
                hookEvent: 'PreToolUse',
              }),
            },
          }
        }

        // Check if we were aborted during hook execution
        if (toolUseContext.abortController.signal.aborted) {
          yield {
            type: 'message',
            message: {
              message: createAttachmentMessage({
                type: 'hook_cancelled',
                hookName: `PreToolUse:${tool.name}`,
                toolUseID,
                hookEvent: 'PreToolUse',
              }),
            },
          }
          yield { type: 'stop' }
          return
        }
      } catch (error) {
        logError(error)
        const durationMs = Date.now() - hookStartTime
        yield {
          type: 'message',
          message: {
            message: createAttachmentMessage({
              type: 'hook_error_during_execution',
              content: formatError(error),
              hookName: `PreToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PreToolUse',
            }),
          },
        }
        yield { type: 'stop' }
      }
    }
  } catch (error) {
    logError(error)
    yield { type: 'stop' }
    return
  }
}

// ---------------------------------------------------------------------------
// A call that stands for several (Tool.hookUnits — the batch Read). Each unit
// gets the hooks a call of its own would, through the single-call dispatchers
// above, several units at once; the call's own input never reaches a hook.
// The folding rules are in src/platform/lifecycleHooks/hookUnits.ts.
// ---------------------------------------------------------------------------

/**
 * PreToolUse per unit. Messages and context pass straight through; the
 * units' permission decisions and updated inputs fold into the one pair the
 * call gets, yielded last — the order the single loop in toolExecution.ts
 * reads them in. A unit's stop stops the call, as a call's own would.
 */
export async function* runPreToolUseHooksForUnits(
  toolUseContext: ToolUseContext,
  tool: Tool,
  units: HookUnits,
  toolUseID: string,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: string | undefined,
): AsyncGenerator<PreToolUseHookEvent> {
  const decisions: (PermissionResult | undefined)[] = []
  const passthrough: (Record<string, unknown> | undefined)[] = []
  const runs = units.inputs.map((input, unit) =>
    tagUnit(
      unit,
      runPreToolUseHooks(
        toolUseContext,
        tool,
        input,
        toolUseID,
        messageId,
        requestId,
        mcpServerType,
        mcpServerBaseUrl,
      ),
    ),
  )
  for await (const { unit, event } of all(runs, UNIT_HOOK_CONCURRENCY)) {
    switch (event.type) {
      case 'hookPermissionResult':
        decisions[unit] = event.hookPermissionResult
        break
      case 'hookUpdatedInput':
        passthrough[unit] = event.updatedInput
        break
      case 'stop':
        yield event
        return
      default:
        yield event
    }
  }
  const verdict = foldPreToolUseUnits(
    units,
    decisions,
    passthrough,
    `PreToolUse:${tool.name}`,
  )
  if (verdict.updatedInput) {
    yield { type: 'hookUpdatedInput', updatedInput: verdict.updatedInput }
  }
  if (verdict.permission) {
    yield { type: 'hookPermissionResult', hookPermissionResult: verdict.permission }
  }
}

/**
 * After the call ran, over the units it ran and showed
 * (ToolResult.unitResults): PostToolUse for each unit that returned, with its
 * input and what it alone returned, and PostToolUseFailure for each unit that
 * failed, with the error a call of its own would have failed with.
 */
export async function* runPostToolUseHooksForUnits<
  Input extends AnyObject,
  Output,
>(
  toolUseContext: ToolUseContext,
  tool: Tool<Input, Output>,
  toolUseID: string,
  messageId: string,
  unitResults: readonly HookUnitResult[],
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: string | undefined,
): AsyncGenerator<PostToolUseHooksResult<Output>> {
  const runs = unitResults.map(
    (unit): AsyncGenerator<PostToolUseHooksResult<Output>, void> => {
      const input = observedUnitInput(tool, unit.input)
      return 'output' in unit
        ? runPostToolUseHooks(
            toolUseContext,
            tool,
            toolUseID,
            messageId,
            input,
            unit.output as Output,
            requestId,
            mcpServerType,
            mcpServerBaseUrl,
          )
        : runPostToolUseFailureHooks(
            toolUseContext,
            tool,
            toolUseID,
            messageId,
            input as z.infer<Input>,
            formatError(unit.error),
            false,
            requestId,
            mcpServerType,
            mcpServerBaseUrl,
          )
    },
  )
  yield* all(runs, UNIT_HOOK_CONCURRENCY)
}

/**
 * PostToolUseFailure for a call that stands for several and failed as a whole
 * — an abort, say: every unit failed with it.
 */
export async function* runPostToolUseFailureHooksForUnits<
  Input extends AnyObject,
>(
  toolUseContext: ToolUseContext,
  tool: Tool<Input, unknown>,
  toolUseID: string,
  messageId: string,
  units: HookUnits,
  error: string,
  isInterrupt: boolean | undefined,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: string | undefined,
): AsyncGenerator<
  MessageUpdateLazy<AttachmentMessage | ProgressMessage<HookProgress>>
> {
  const runs = units.inputs.map(input =>
    runPostToolUseFailureHooks(
      toolUseContext,
      tool,
      toolUseID,
      messageId,
      input as z.infer<Input>,
      error,
      isInterrupt,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
    ),
  )
  yield* all(runs, UNIT_HOOK_CONCURRENCY)
}

/** A unit's input as a hook sees it: backfilled, as toolExecution.ts backfills a call's. */
function observedUnitInput(
  tool: Pick<Tool, 'backfillObservableInput'>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const observed = { ...input }
  tool.backfillObservableInput?.(observed)
  return observed
}
