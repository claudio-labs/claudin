import { feature } from 'bun:bundle'
import type {
  ContentBlockParam,
  ToolResultBlockParam,
  ToolUseBlock,
} from '@anthropic-ai/sdk/resources/index.mjs'
import {
  addToToolDuration,
  getStatsStore,
} from 'src/platform/bootstrap/state.js'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import {
  findToolByName,
  type Tool,
  type ToolProgress,
  type ToolProgressData,
  type ToolUseContext,
} from 'src/tools/Tool.js'
import type { BashToolInput } from 'src/tools/BashTool/bashSchemas.js'
import { startSpeculativeClassifierCheck } from 'src/tools/BashTool/bashPermissions.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { invalidateCacheForWrite } from 'src/agent/tools/cacheInvalidation.js'
import { settleOwnWrites } from 'src/agent/attachments/ownWrites.js'
import { getAllBaseTools } from 'src/tools/tools.js'
import type { HookProgress } from 'src/shared/types/hooks.js'
import type {
  AssistantMessage,
  Message,
  ProgressMessage,
  StopHookInfo,
} from 'src/shared/types/message.js'
import { recordFromVerdict } from 'src/permissions/toolPermission/permissionLogging.js'
import { count } from 'src/shared/data/array.js'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import { logForDebugging } from 'src/shared/debug.js'
import {
  getErrnoCode,
  isAbortError,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/shared/errors.js'
import { executePermissionDeniedHooks } from 'src/platform/lifecycleHooks/hooks.js'
import { logError } from 'src/shared/log.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import {
  detectSerialEditStreak,
  EDIT_TOOL_NAMES,
  renderSerialEditNudge,
  SERIAL_EDIT_THRESHOLD,
} from 'src/tools/shared/serialEditNudge.js'
import {
  CANCEL_MESSAGE,
  createProgressMessage,
  createStopHookSummaryMessage,
  createToolResultStopMessage,
  createUserMessage,
} from 'src/agent/messages/messages.js'
import { withHookRewriteNote } from 'src/agent/messages/rejection.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from 'src/permissions/PermissionResult.js'
import {
  startSessionActivity,
  stopSessionActivity,
} from 'src/sessions/sessionActivity.js'
import { Stream } from 'src/shared/stream.js'
import { stripPlaceholderOptionalFields } from 'src/agent/tools/toolInputPlaceholders.js'
import { transportSendsStrictToolSchemas } from 'src/providers/presets/providerConfig.js'
import {
  processPreMappedToolResultBlock,
  processToolResultBlock,
} from 'src/agent/tools/toolResultStorage.js'
import { isClientGatewayTool } from 'src/agent/tools/toolSearch.js'
import {
  getLoggingSafeMcpBaseUrl,
  isMcpTool,
} from 'src/mcp/mcpStringUtils.js'
import {
  resolveHookPermissionDecision,
  runPostToolUseHooks,
  runPostToolUseHooksForUnits,
  runPreToolUseHooks,
  runPreToolUseHooksForUnits,
} from 'src/agent/tools/toolHooks.js'
import {
  adviceNoteAfterCall,
  askToolAdvice,
  renderToolAdvice,
  withRepeatedFailureHint,
  withToolAdvice,
} from 'src/agent/tools/toolHints.js'
import { prepareToolCall } from 'src/agent/tools/toolCallPrep.js'
import { handleToolCallError } from 'src/agent/tools/toolErrorPath.js'
import {
  getMcpServerBaseUrlFromToolName,
  getMcpServerType,
  type McpServerType,
} from 'src/agent/tools/toolMcpRoute.js'

export type { McpServerType } from 'src/agent/tools/toolMcpRoute.js'
export { adviceNoteAfterCall, withRepeatedFailureHint } from 'src/agent/tools/toolHints.js'
export {
  buildSchemaNotSentHint,
  getSchemaValidationErrorOverride,
  getSchemaValidationToolUseResult,
} from 'src/agent/tools/toolCallPrep.js'

/** Minimum total hook duration (ms) to show inline timing summary */
export const HOOK_TIMING_DISPLAY_THRESHOLD_MS = 500
/** Log a debug warning when hooks/permission-decision block for this long. Matches
 * BashTool's PROGRESS_THRESHOLD_MS — the collapsed view feels stuck past this. */
const SLOW_PHASE_LOG_THRESHOLD_MS = 2000

/**
 * Classify a tool execution error into a telemetry-safe string.
 *
 * In minified/external builds, `error.constructor.name` is mangled into
 * short identifiers like "nJT" or "Chq" — useless for diagnostics.
 * This function extracts structured, telemetry-safe information instead:
 * - TelemetrySafeError: use its telemetryMessage (already vetted)
 * - Node.js fs errors: log the error code (ENOENT, EACCES, etc.)
 * - Known error types: use their unminified name
 * - Fallback: "Error" (better than a mangled 3-char identifier)
 */
export function classifyToolError(error: unknown): string {
  if (
    error instanceof TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  ) {
    return error.telemetryMessage.slice(0, 200)
  }
  if (error instanceof Error) {
    // Node.js filesystem errors have a `code` property (ENOENT, EACCES, etc.)
    // These are safe to log and much more useful than the constructor name.
    const errnoCode = getErrnoCode(error)
    if (typeof errnoCode === 'string') {
      return `Error:${errnoCode}`
    }
    // ShellError, ImageSizeError, etc. have stable `.name` properties
    // that survive minification (they're set in the constructor).
    if (error.name && error.name !== 'Error' && error.name.length > 3) {
      return error.name.slice(0, 60)
    }
    return 'Error'
  }
  return 'UnknownError'
}

function getNextImagePasteId(messages: Message[]): number {
  let maxId = 0
  for (const message of messages) {
    if (message.type === 'user' && message.imagePasteIds) {
      for (const id of message.imagePasteIds) {
        if (id > maxId) maxId = id
      }
    }
  }
  return maxId + 1
}

export type MessageUpdateLazy<M extends Message = Message> = {
  message: M
  contextModifier?: {
    toolUseID: string
    modifyContext: (context: ToolUseContext) => ToolUseContext
  }
}

export async function* runToolUse(
  toolUse: ToolUseBlock,
  assistantMessage: AssistantMessage,
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy, void> {
  const toolName = toolUse.name
  // First try to find in the available tools (what the model sees)
  let tool = findToolByName(toolUseContext.options.tools, toolName)

  // If not found, check if it's a deprecated tool being called by alias
  // (e.g., old transcripts calling "KillShell" which is now an alias for "TaskStop")
  // Only fall back for tools where the name matches an alias, not the primary name
  if (!tool) {
    const fallbackTool = findToolByName(getAllBaseTools(), toolName)
    // Only use fallback if the tool was found via alias (deprecated name)
    if (fallbackTool && fallbackTool.aliases?.includes(toolName)) {
      tool = fallbackTool
    }
  }
  const messageId = assistantMessage.message.id
  const requestId = assistantMessage.requestId
  const mcpServerType = getMcpServerType(
    toolName,
    toolUseContext.options.mcpClients,
  )
  const mcpServerBaseUrl = getMcpServerBaseUrlFromToolName(
    toolName,
    toolUseContext.options.mcpClients,
  )

  // Check if the tool exists
  if (!tool) {
    logForDebugging(`Unknown tool ${toolName}: ${toolUse.id}`)
    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: withRepeatedFailureHint(
              `<tool_use_error>Error: No such tool available: ${toolName}</tool_use_error>`,
              toolName,
              toolUse.input,
              toolUseContext,
            ),
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: `Error: No such tool available: ${toolName}`,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
    return
  }

  // The Codex transport cannot express "argument omitted": it forces every
  // property into `required`, so the model sends a placeholder ("" / null) for
  // the ones it did not want to pass. Drop those before anything downstream —
  // validation, permissions and the repeated-failure streak all key off this
  // object. Gated on the transport this request actually uses, because `""` is
  // a legitimate argument everywhere else; the model is passed explicitly
  // since a session can run a different model than its profile's primary
  // (`/model`, a sub-agent override, the fallback model). The whole tool goes
  // in, not its zod schema: an MCP tool's real schema is inputJSONSchema. A
  // deferred tool called through the non-strict tool-search gateway sent its
  // arguments as written, so they stay.
  let toolInput = toolUse.input as { [key: string]: string }
  try {
    if (
      transportSendsStrictToolSchemas(toolUseContext.options.mainLoopModel) &&
      !isClientGatewayTool(tool, toolUseContext.options.mainLoopModel)
    ) {
      toolInput = stripPlaceholderOptionalFields(tool, toolInput)
    }

    if (toolUseContext.abortController.signal.aborted) {
      const content = createToolResultStopMessage(toolUse.id)
      yield {
        message: createUserMessage({
          content: [content],
          toolUseResult: CANCEL_MESSAGE,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      }
      return
    }

    for await (const update of streamedCheckPermissionsAndCallTool(
      tool,
      toolUse.id,
      toolInput,
      toolUseContext,
      canUseTool,
      assistantMessage,
      messageId,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
    )) {
      yield update
    }
  } catch (error) {
    logError(error)
    const errorMessage = error instanceof Error ? error.message : String(error)
    const toolInfo = tool ? ` (${tool.name})` : ''
    const detailedError = `Error calling tool${toolInfo}: ${errorMessage}`

    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: withRepeatedFailureHint(
              `<tool_use_error>${detailedError}</tool_use_error>`,
              tool.name,
              toolInput,
              toolUseContext,
              // Same exclusion the inner error path applies at the bottom of
              // this file: a user interrupt is not a failure. Without it a
              // cancelled call renders as `Error calling tool (X): …`, which
              // matches none of the USER_CONTROL_SENTINELS, so it both
              // receives the hint and counts toward a later streak — telling
              // the model it "failed 4 times in a row" for aborts the user
              // asked for.
              //
              // isAbortError, not `instanceof AbortError`: this is the
              // outermost catch, so it also sees the raw DOMException an
              // AbortSignal throws and the SDK's APIUserAbortError, neither of
              // which is our class. utils/errors.ts owns that classification.
              isAbortError(error),
            ),
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: detailedError,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
  }
}

/**
 * Just-in-time nudge for a model landing one file per edit turn instead of
 * batching the change into a single atomic patch. Appended to the SUCCESSFUL
 * tool_result: the errored paths already carry withRepeatedFailureHint, and
 * stacking two <system-reminder>s on one failure buries both.
 *
 * Gated OFF by default (SERIAL_EDIT_NUDGE in scripts/build/build.ts). The sibling
 * intervention, SERIAL_READ_NUDGE, was benched at zero adoption and killed, so
 * an appended reminder is not assumed to work — this exists to be measured. The
 * part of the same work that does not depend on persuasion (read-before-edit
 * refusals that name `view='full'` instead of claiming the file was never read)
 * is unconditional and lives in applyPatch.ts / FileEditTool.ts.
 */
function withSerialEditHint(
  block: ToolResultBlockParam,
  toolName: string,
  toolUseContext: ToolUseContext,
  currentInput: unknown,
): ToolResultBlockParam {
  if (isEnvTruthy(process.env.CLAUDIN_DISABLE_TOOL_REMINDERS)) return block
  // `feature()` must sit directly in an if/ternary for the build preprocessor.
  if (!feature('SERIAL_EDIT_NUDGE')) return block
  if (!EDIT_TOOL_NAMES.has(toolName)) return block
  // Non-string content is an image/structured result; there is nothing to
  // append to without changing the block's shape.
  if (typeof block.content !== 'string') return block
  const messages = toolUseContext.messages
  if (!Array.isArray(messages)) return block
  // The call being answered is NOT in `messages` — query.ts freezes that array
  // before the current turn streams — so it has to be passed in explicitly.
  // Without it a successful multi-file patch gets nudged for the single-file
  // turns that preceded it, which inverts the whole instrument.
  const streak = detectSerialEditStreak(messages, {
    currentCall: { name: toolName, input: currentInput },
  })
  if (streak < SERIAL_EDIT_THRESHOLD) return block
  return { ...block, content: block.content + renderSerialEditNudge(streak) }
}

function streamedCheckPermissionsAndCallTool(
  tool: Tool,
  toolUseID: string,
  input: { [key: string]: boolean | string | number },
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>,
): AsyncIterable<MessageUpdateLazy> {
  // This is a bit of a hack to get progress events and final results
  // into a single async iterable.
  //
  // Ideally the progress reporting and tool call reporting would
  // be via separate mechanisms.
  const stream = new Stream<MessageUpdateLazy>()
  checkPermissionsAndCallTool(
    tool,
    toolUseID,
    input,
    toolUseContext,
    canUseTool,
    assistantMessage,
    messageId,
    requestId,
    mcpServerType,
    mcpServerBaseUrl,
    progress => {
      stream.enqueue({
        message: createProgressMessage({
          toolUseID: progress.toolUseID,
          parentToolUseID: toolUseID,
          data: progress.data,
        }),
      })
    },
  )
    .then(results => {
      for (const result of results) {
        stream.enqueue(result)
      }
    })
    .catch(error => {
      stream.error(error)
    })
    .finally(() => {
      stream.done()
    })
  return stream
}

async function checkPermissionsAndCallTool(
  tool: Tool,
  toolUseID: string,
  input: { [key: string]: boolean | string | number },
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>,
  onToolProgress: (
    progress: ToolProgress<ToolProgressData> | ProgressMessage<HookProgress>,
  ) => void,
): Promise<MessageUpdateLazy[]> {
  const prep = await prepareToolCall(
    tool,
    toolUseID,
    input,
    toolUseContext,
    assistantMessage,
  )
  if (Array.isArray(prep)) return prep
  const { resolvedInput } = prep
  // What prep changed in the input — a number run at its maximum, a missing
  // X.tsx read as X.ts — said in the result, whether the call succeeds or throws.
  const inputNote = prep.note === undefined ? null : `\n\n${prep.note}`
  // Speculatively start the bash allow classifier check early so it runs in
  // parallel with pre-tool hooks, deny/ask classifiers, and permission dialog
  // setup. The UI indicator (setClassifierChecking) is NOT set here — it's
  // set in interactiveHandler.ts only when the permission check returns `ask`
  // with a pendingClassifierCheck. This avoids flashing "classifier running"
  // for commands that auto-allow via prefix rules.
  if (
    tool.name === BASH_TOOL_NAME &&
    resolvedInput &&
    'command' in resolvedInput
  ) {
    const appState = toolUseContext.getAppState()
    startSpeculativeClassifierCheck(
      (resolvedInput as BashToolInput).command,
      appState.toolPermissionContext,
      toolUseContext.abortController.signal,
      toolUseContext.options.isNonInteractiveSession,
    )
  }

  const resultingMessages = []

  // Defense-in-depth: strip _simulatedSedEdit from model-provided Bash input.
  // This field is internal-only — it must only be injected by the permission
  // system (SedEditPermissionRequest) after user approval. If the model supplies
  // it, the schema's strictObject should already reject it, but we strip here
  // as a safeguard against future regressions.
  let processedInput = resolvedInput
  if (
    tool.name === BASH_TOOL_NAME &&
    processedInput &&
    typeof processedInput === 'object' &&
    '_simulatedSedEdit' in processedInput
  ) {
    const { _simulatedSedEdit: _, ...rest } =
      processedInput as typeof processedInput & {
        _simulatedSedEdit: unknown
      }
    processedInput = rest as typeof processedInput
  }

  // Backfill legacy/derived fields on a shallow clone so hooks/canUseTool see
  // them without affecting tool.call(). SendMessageTool adds fields; file
  // tools overwrite file_path with expandPath — that mutation must not reach
  // call() because tool results embed the input path verbatim (e.g. "File
  // created successfully at: {path}"), and changing it alters the serialized
  // transcript and VCR fixture hashes. If a hook/permission later returns a
  // fresh updatedInput, callInput converges on it below — that replacement
  // is intentional and should reach call().
  let callInput = processedInput
  const backfilledClone =
    tool.backfillObservableInput &&
    typeof processedInput === 'object' &&
    processedInput !== null
      ? ({ ...processedInput } as typeof processedInput)
      : null
  if (backfilledClone) {
    tool.backfillObservableInput!(backfilledClone as Record<string, unknown>)
    processedInput = backfilledClone
  }

  // A call that stands for several calls of its tool — the batch Read — is
  // those calls to every hook: each runs once per unit, with the unit's own
  // input, and never with this call's (Tool.hookUnits, toolHooks.ts).
  const hookUnits = tool.hookUnits?.(callInput)

  let shouldPreventContinuation = false
  let stopReason: string | undefined
  let hookPermissionResult: PermissionResult | undefined
  // What the hooks got; a passthrough rewrite below replaces processedInput.
  const preHookInput = processedInput
  const preToolHookInfos: StopHookInfo[] = []
  const preToolHookStart = Date.now()
  const preToolHooks = hookUnits
    ? runPreToolUseHooksForUnits(
        toolUseContext,
        tool,
        hookUnits,
        toolUseID,
        assistantMessage.message.id,
        requestId,
        mcpServerType,
        mcpServerBaseUrl,
      )
    : runPreToolUseHooks(
        toolUseContext,
        tool,
        processedInput,
        toolUseID,
        assistantMessage.message.id,
        requestId,
        mcpServerType,
        mcpServerBaseUrl,
      )
  for await (const result of preToolHooks) {
    switch (result.type) {
      case 'message':
        if (result.message.message.type === 'progress') {
          onToolProgress(result.message.message)
        } else {
          resultingMessages.push(result.message)
          const att = result.message.message.attachment
          if (
            att &&
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            preToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
        break
      case 'hookPermissionResult':
        hookPermissionResult = result.hookPermissionResult
        break
      case 'hookUpdatedInput':
        // Hook provided updatedInput without making a permission decision (passthrough)
        // Update processedInput so it's used in the normal permission flow
        processedInput = result.updatedInput
        break
      case 'preventContinuation':
        shouldPreventContinuation = result.shouldPreventContinuation
        break
      case 'stopReason':
        stopReason = result.stopReason
        break
      case 'additionalContext':
        resultingMessages.push(result.message)
        break
      case 'stop':
        getStatsStore()?.observe(
          'pre_tool_hook_duration_ms',
          Date.now() - preToolHookStart,
        )
        resultingMessages.push({
          message: createUserMessage({
            content: [createToolResultStopMessage(toolUseID)],
            toolUseResult: `Error: ${stopReason}`,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        })
        return resultingMessages
    }
  }
  const preToolHookDurationMs = Date.now() - preToolHookStart
  getStatsStore()?.observe('pre_tool_hook_duration_ms', preToolHookDurationMs)
  if (preToolHookDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS) {
    logForDebugging(
      `Slow PreToolUse hooks: ${preToolHookDurationMs}ms for ${tool.name} (${preToolHookInfos.length} hooks)`,
      { level: 'info' },
    )
  }

  // Check whether we have permission to use the tool,
  // and ask the user for permission if we don't
  const permissionMode = toolUseContext.getAppState().toolPermissionContext.mode
  const permissionStart = Date.now()

  // A hook rewrote the input without deciding: the permission step still
  // judges the rewrite (it is what runs), told who wrote it. Only this step
  // gets it — call() runs with the context as it was.
  const hookInputRewrite =
    processedInput !== preHookInput
      ? { originalInput: preHookInput, hookName: `PreToolUse:${tool.name}` }
      : undefined
  const resolved = await resolveHookPermissionDecision(
    hookPermissionResult,
    tool,
    processedInput,
    hookInputRewrite ? { ...toolUseContext, hookInputRewrite } : toolUseContext,
    canUseTool,
    assistantMessage,
    toolUseID,
  )
  const permissionDecision = resolved.decision
  processedInput = resolved.input
  const permissionDurationMs = Date.now() - permissionStart
  // In auto mode, canUseTool awaits the classifier (side_query) — if that's
  // slow the collapsed view shows "Running…" with no (Ns) tick since
  // bash_progress hasn't started yet. Auto-only: in default mode this timer
  // includes interactive-dialog wait (user think time), which is just noise.
  if (
    permissionDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS &&
    permissionMode === 'auto'
  ) {
    logForDebugging(
      `Slow permission decision: ${permissionDurationMs}ms for ${tool.name} ` +
        `(mode=${permissionMode}, behavior=${permissionDecision.behavior})`,
      { level: 'info' },
    )
  }

  // Add message if permission was granted/denied by PermissionRequest hook
  if (
    permissionDecision.decisionReason?.type === 'hook' &&
    permissionDecision.decisionReason.hookName === 'PermissionRequest' &&
    permissionDecision.behavior !== 'ask'
  ) {
    resultingMessages.push({
      message: createAttachmentMessage({
        type: 'hook_permission_decision',
        decision: permissionDecision.behavior,
        toolUseID,
        hookEvent: 'PermissionRequest',
      }),
    })
  }

  if (permissionDecision.behavior !== 'allow') {
    logForDebugging(`${tool.name} tool permission denied`)
    // The store's entry when the canUseTool logged one (the REPL's, with who
    // answered and how long it took), else the verdict's own.
    const deniedBy = toolUseContext.toolDecisions?.get(toolUseID) ?? recordFromVerdict(permissionDecision)
    toolUseContext.toolDecisions?.delete(toolUseID)

    let errorMessage = permissionDecision.message
    // Only use generic "Execution stopped" message if we don't have a detailed hook message
    if (shouldPreventContinuation && !errorMessage) {
      errorMessage = `Execution stopped by PreToolUse hook${stopReason ? `: ${stopReason}` : ''}`
    }
    // Whatever refused a rewritten call, the model is told the hook wrote it.
    errorMessage = withHookRewriteNote(errorMessage, hookInputRewrite, tool.name, processedInput)

    // Build top-level content: tool_result (text-only for is_error compatibility) + images alongside
    const messageContent: ContentBlockParam[] = [
      {
        type: 'tool_result',
        content: errorMessage,
        is_error: true,
        tool_use_id: toolUseID,
      },
    ]

    // Add image blocks at top level (not inside tool_result, which rejects non-text with is_error)
    const rejectContentBlocks =
      permissionDecision.behavior === 'ask'
        ? permissionDecision.contentBlocks
        : undefined
    if (rejectContentBlocks?.length) {
      messageContent.push(...rejectContentBlocks)
    }

    // Generate sequential imagePasteIds so each image renders with a distinct label
    let rejectImageIds: number[] | undefined
    if (rejectContentBlocks?.length) {
      const imageCount = count(
        rejectContentBlocks,
        (b: ContentBlockParam) => b.type === 'image',
      )
      if (imageCount > 0) {
        const startId = getNextImagePasteId(toolUseContext.messages)
        rejectImageIds = Array.from(
          { length: imageCount },
          (_, i) => startId + i,
        )
      }
    }

    resultingMessages.push({
      message: createUserMessage({
        content: messageContent,
        imagePasteIds: rejectImageIds,
        toolUseResult: `Error: ${errorMessage}`,
        sourceToolAssistantUUID: assistantMessage.uuid,
        permissionDecision: deniedBy,
      }),
    })

    // Run PermissionDenied hooks for auto mode classifier denials.
    // If a hook returns {retry: true}, tell the model it may retry.
    if (
      feature('TRANSCRIPT_CLASSIFIER') &&
      permissionDecision.decisionReason?.type === 'classifier' &&
      permissionDecision.decisionReason.classifier === 'auto-mode'
    ) {
      let hookSaysRetry = false
      for await (const result of executePermissionDeniedHooks(
        tool.name,
        toolUseID,
        processedInput,
        permissionDecision.decisionReason.reason ?? 'Permission denied',
        toolUseContext,
        permissionMode,
        toolUseContext.abortController.signal,
      )) {
        if (result.retry) hookSaysRetry = true
      }
      if (hookSaysRetry) {
        resultingMessages.push({
          message: createUserMessage({
            content:
              'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.',
            isMeta: true,
          }),
        })
      }
    }

    return resultingMessages
  }

  // Use the updated input from permissions if provided
  // (Don't overwrite if undefined - processedInput may have been modified by passthrough hooks)
  if (permissionDecision.updatedInput !== undefined) {
    processedInput = permissionDecision.updatedInput
  }

  // Copied onto the call's tool_result message (or the verdict's own, as on
  // the deny path), and removed from the per-turn map by the finally below.
  const decisionInfo = toolUseContext.toolDecisions?.get(toolUseID)
  const permissionRecord = decisionInfo ?? recordFromVerdict(permissionDecision)

  const startTime = Date.now()
  // Where the call started, for naming the files it changed (ownWrites.ts).
  const callCwd = getCwd()

  startSessionActivity('tool_exec')
  // If processedInput still points at the backfill clone, no hook/permission
  // replaced it — pass the pre-backfill callInput so call() sees the model's
  // original field values. Otherwise converge on the hook-supplied input.
  // Permission/hook flows may return a fresh object derived from the
  // backfilled clone (e.g. via inputSchema.parse). If its file_path matches
  // the backfill-expanded value, restore the model's original so the tool
  // result string embeds the path the model emitted — keeps transcript/VCR
  // hashes stable. Other hook modifications flow through unchanged.
  if (
    backfilledClone &&
    processedInput !== callInput &&
    typeof processedInput === 'object' &&
    processedInput !== null &&
    'file_path' in processedInput &&
    'file_path' in (callInput as Record<string, unknown>) &&
    (processedInput as Record<string, unknown>).file_path ===
      (backfilledClone as Record<string, unknown>).file_path
  ) {
    callInput = {
      ...processedInput,
      file_path: (callInput as Record<string, unknown>).file_path,
    } as typeof processedInput
  } else if (processedInput !== backfilledClone) {
    callInput = processedInput
  }
  // Asked once, after permission and before the call, so a lane's one-shot
  // memo is spent whether the command then succeeds or fails. Rendered now:
  // the note reads the transcript for tools already loaded, and the call does
  // not change it.
  const advice = await askToolAdvice(tool, callInput, toolUseContext)
  const adviceNote = advice
    ? renderToolAdvice(advice, toolUseContext.options.tools, toolUseContext.messages ?? [])
    : null
  try {
    const result = await tool.call(
      callInput,
      {
        ...toolUseContext,
        toolUseId: toolUseID,
        userModified: permissionDecision.userModified ?? false,
        permissionDecisionReason: permissionDecision.decisionReason,
      },
      canUseTool,
      assistantMessage,
      progress => {
        onToolProgress({
          toolUseID: progress.toolUseID,
          data: progress.data,
        })
      },
    )
    const durationMs = Date.now() - startTime
    addToToolDuration(durationMs)
    // What a read file became while this call ran is the call's
    // (agent/attachments/ownWrites.ts): claimed before the PostToolUse hooks
    // run, so the watcher never reports it as the user's. A child's are also
    // recorded for its parent's watcher (childWrites.ts).
    const ownWrites = await settleOwnWrites(tool, callInput, toolUseContext.readFileState, startTime, callCwd, toolUseContext.agentId !== undefined)
    const ownWritesNote = ownWrites.note === null ? null : `\n\n${ownWrites.note}`
    const resultAdviceNote = adviceNoteAfterCall(tool, callInput, result.data, adviceNote)

    // Invalidate the local tool-result cache for any successful write. Reads
    // (Read/Glob/Grep/LSP) are populated by the buildTool wrapper; this side
    // clears stale entries when their underlying state changes.
    // Use callInput (the model's original path) rather than processedInput
    // (backfill-expanded) so the key matches what the Read/Glob/Grep cache
    // stored when the model called those tools with the same path string.
    invalidateCacheForWrite(tool.name, callInput as Record<string, unknown>)

    // Capture structured output from tool result if present
    if (typeof result === 'object' && 'structured_output' in result) {
      // Store the structured output in an attachment message
      resultingMessages.push({
        message: createAttachmentMessage({
          type: 'structured_output',
          data: result.structured_output,
        }),
      })
    }

    // Map the tool result to API format once and cache it. This block is reused
    // by addToolResult (skipping the remap).
    const mappedToolResultBlock = tool.mapToolResultToToolResultBlockParam(
      result.data,
      toolUseID,
    )

    // Run PostToolUse hooks
    let toolOutput = result.data
    const hookResults = []
    const toolContextModifier = result.contextModifier
    const mcpMeta = result.mcpMeta

    async function addToolResult(
      toolUseResult: unknown,
      preMappedBlock?: ToolResultBlockParam,
    ) {
      // Use the pre-mapped block when available (non-MCP tools where hooks
      // don't modify the output), otherwise map from scratch.
      const toolResultBlock = preMappedBlock
        ? await processPreMappedToolResultBlock(preMappedBlock, tool)
        : await processToolResultBlock(tool, toolUseResult, toolUseID)

      // Build content blocks - tool result first, then optional feedback
      const contentBlocks: ContentBlockParam[] = [
        withToolAdvice(
          withToolAdvice(
            withToolAdvice(
              withSerialEditHint(
                toolResultBlock,
                tool.name,
                toolUseContext,
                processedInput,
              ),
              inputNote,
            ),
            ownWritesNote,
          ),
          resultAdviceNote,
        ),
      ]
      // Add accept feedback if user provided feedback when approving
      // (acceptFeedback only exists on PermissionAllowDecision, which is guaranteed here)
      if (
        'acceptFeedback' in permissionDecision &&
        permissionDecision.acceptFeedback
      ) {
        contentBlocks.push({
          type: 'text',
          text: permissionDecision.acceptFeedback,
        })
      }

      // Add content blocks (e.g., pasted images) from the permission decision
      const allowContentBlocks =
        'contentBlocks' in permissionDecision
          ? permissionDecision.contentBlocks
          : undefined
      if (allowContentBlocks?.length) {
        contentBlocks.push(...allowContentBlocks)
      }

      // Generate sequential imagePasteIds so each image renders with a distinct label
      let allowImageIds: number[] | undefined
      if (allowContentBlocks?.length) {
        const imageCount = count(
          allowContentBlocks,
          (b: ContentBlockParam) => b.type === 'image',
        )
        if (imageCount > 0) {
          const startId = getNextImagePasteId(toolUseContext.messages)
          allowImageIds = Array.from(
            { length: imageCount },
            (_, i) => startId + i,
          )
        }
      }

      resultingMessages.push({
        message: createUserMessage({
          content: contentBlocks,
          imagePasteIds: allowImageIds,
          toolUseResult:
            toolUseContext.agentId && !toolUseContext.preserveToolUseResults
              ? undefined
              : toolUseResult,
          mcpMeta: toolUseContext.agentId ? undefined : mcpMeta,
          sourceToolAssistantUUID: assistantMessage.uuid,
          permissionDecision: permissionRecord,
          refreshedFiles: ownWrites.changed.length > 0 ? [...ownWrites.changed] : undefined,
        }),
        contextModifier: toolContextModifier
          ? {
              toolUseID: toolUseID,
              modifyContext: toolContextModifier,
            }
          : undefined,
      })
    }

    // TOOD(hackyon): refactor so we don't have different experiences for MCP tools
    if (!isMcpTool(tool)) {
      await addToolResult(toolOutput, mappedToolResultBlock)
    }

    const postToolHookInfos: StopHookInfo[] = []
    const postToolHookStart = Date.now()
    const postToolHooks = hookUnits
      ? runPostToolUseHooksForUnits(
          toolUseContext,
          tool,
          toolUseID,
          assistantMessage.message.id,
          result.unitResults ?? [],
          requestId,
          mcpServerType,
          mcpServerBaseUrl,
        )
      : runPostToolUseHooks(
          toolUseContext,
          tool,
          toolUseID,
          assistantMessage.message.id,
          processedInput,
          toolOutput,
          requestId,
          mcpServerType,
          mcpServerBaseUrl,
        )
    for await (const hookResult of postToolHooks) {
      if ('updatedMCPToolOutput' in hookResult) {
        if (isMcpTool(tool)) {
          toolOutput = hookResult.updatedMCPToolOutput
        }
      } else if (isMcpTool(tool)) {
        hookResults.push(hookResult)
        if (hookResult.message.type === 'attachment') {
          const att = hookResult.message.attachment
          if (
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            postToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
      } else {
        resultingMessages.push(hookResult)
        if (hookResult.message.type === 'attachment') {
          const att = hookResult.message.attachment
          if (
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            postToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
      }
    }
    const postToolHookDurationMs = Date.now() - postToolHookStart
    if (postToolHookDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS) {
      logForDebugging(
        `Slow PostToolUse hooks: ${postToolHookDurationMs}ms for ${tool.name} (${postToolHookInfos.length} hooks)`,
        { level: 'info' },
      )
    }

    if (isMcpTool(tool)) {
      await addToolResult(toolOutput)
    }

    // If the tool provided new messages, add them to the list to return.
    if (result.newMessages && result.newMessages.length > 0) {
      for (const message of result.newMessages) {
        resultingMessages.push({ message })
      }
    }
    // If hook indicated to prevent continuation after successful execution, yield a stop reason message
    if (shouldPreventContinuation) {
      resultingMessages.push({
        message: createAttachmentMessage({
          type: 'hook_stopped_continuation',
          message: stopReason || 'Execution stopped by hook',
          hookName: `PreToolUse:${tool.name}`,
          toolUseID: toolUseID,
          hookEvent: 'PreToolUse',
        }),
      })
    }

    // Yield the remaining hook results after the other messages are sent
    for (const hookResult of hookResults) {
      resultingMessages.push(hookResult)
    }
    return resultingMessages
  } catch (error) {
    return await handleToolCallError(error, {
      tool,
      toolUseID,
      input,
      toolUseContext,
      assistantMessage,
      messageId,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
      processedInput,
      callInput,
      hookUnits,
      startTime,
      callCwd,
      inputNote,
      adviceNote,
      permissionRecord,
    })
  } finally {
    stopSessionActivity('tool_exec')
    // Clean up this tool call's decision entry
    if (decisionInfo) {
      toolUseContext.toolDecisions?.delete(toolUseID)
    }
  }
}
