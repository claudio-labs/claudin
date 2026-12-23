// The caught-error path of a tool call (PostToolUseFailure hooks, the errored tool_result), moved out of toolExecution.ts.
import { addToToolDuration } from 'src/platform/bootstrap/state.js'
import type { HookUnits, Tool, ToolUseContext } from 'src/tools/Tool.js'
import { settleOwnWrites } from 'src/agent/attachments/ownWrites.js'
import type { HookProgress } from 'src/shared/types/hooks.js'
import type { AssistantMessage, AttachmentMessage, ProgressMessage } from 'src/shared/types/message.js'
import type { ToolPermissionRecord } from 'src/shared/types/permissions.js'
import { logForDebugging } from 'src/shared/debug.js'
import { AbortError, errorMessage, ShellError } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { formatError } from 'src/agent/tools/toolErrors.js'
import { getPersistenceThreshold, pageErrorText } from 'src/agent/tools/toolResultStorage.js'
import { McpAuthError, McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/mcp/client.js'
import { isConnectorOfAnotherAccount } from 'src/mcp/serverUpdate.js'
import type { getLoggingSafeMcpBaseUrl } from 'src/mcp/mcpStringUtils.js'
import { runPostToolUseFailureHooks, runPostToolUseFailureHooksForUnits } from 'src/agent/tools/toolHooks.js'
import { withRepeatedFailureHint } from 'src/agent/tools/toolHints.js'
import type { McpServerType } from 'src/agent/tools/toolMcpRoute.js'
import type { MessageUpdateLazy } from 'src/agent/tools/toolExecution.js'

type ToolErrorPathDeps = {
  tool: Tool
  toolUseID: string
  input: { [key: string]: boolean | string | number }
  toolUseContext: ToolUseContext
  assistantMessage: AssistantMessage
  messageId: string
  requestId: string | undefined
  mcpServerType: McpServerType
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>
  processedInput: Record<string, unknown>
  callInput: Record<string, unknown>
  hookUnits: HookUnits | undefined
  startTime: number
  callCwd: string
  /** What prep changed in the input (toolCallPrep.ts), with its leading blank line. */
  inputNote: string | null
  adviceNote: string | null
  permissionRecord: ToolPermissionRecord
}

export async function handleToolCallError(
  error: unknown,
  {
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
  }: ToolErrorPathDeps,
): Promise<MessageUpdateLazy[]> {
  const durationMs = Date.now() - startTime
  addToToolDuration(durationMs)
  // A failed or interrupted call changed what it changed: a python edit
  // followed by a failing test run still claims the edit.
  const ownWrites = await settleOwnWrites(tool, callInput, toolUseContext.readFileState, startTime, callCwd, toolUseContext.agentId !== undefined)

  // Handle MCP auth errors by updating the client status to 'needs-auth'
  // This updates the /mcp display to show the server needs re-authorization
  if (error instanceof McpAuthError) {
    toolUseContext.setAppState(prevState => {
      const serverName = error.serverName
      const existingClientIndex = prevState.mcp.clients.findIndex(
        c => c.name === serverName,
      )
      if (existingClientIndex === -1) {
        return prevState
      }
      const existingClient = prevState.mcp.clients[existingClientIndex]
      // Only update if client was connected (don't overwrite other states)
      if (!existingClient || existingClient.type !== 'connected') {
        return prevState
      }
      if (isConnectorOfAnotherAccount(existingClient.config, error.profileId)) {
        return prevState
      }
      const updatedClients = [...prevState.mcp.clients]
      updatedClients[existingClientIndex] = {
        name: serverName,
        type: 'needs-auth' as const,
        config: existingClient.config,
      }
      return {
        ...prevState,
        mcp: {
          ...prevState.mcp,
          clients: updatedClients,
        },
      }
    })
  }

  if (!(error instanceof AbortError)) {
    const errorMsg = errorMessage(error)
    logForDebugging(
      `${tool.name} tool error (${durationMs}ms): ${errorMsg.slice(0, 200)}`,
    )
    if (!(error instanceof ShellError)) {
      logError(error)
    }
  }
  const content = await pageErrorText(formatError(error), getPersistenceThreshold(tool.maxResultSizeChars))

  // Determine if this was a user interrupt
  const isInterrupt = error instanceof AbortError

  // Run PostToolUseFailure hooks
  const hookMessages: MessageUpdateLazy<
    AttachmentMessage | ProgressMessage<HookProgress>
  >[] = []
  // The units of the input that ran — a PreToolUse hook may have rewritten one.
  const failedUnits = hookUnits && (tool.hookUnits?.(callInput) ?? hookUnits)
  const failureHooks = failedUnits
    ? runPostToolUseFailureHooksForUnits(
        toolUseContext,
        tool,
        toolUseID,
        messageId,
        failedUnits,
        content,
        isInterrupt,
        requestId,
        mcpServerType,
        mcpServerBaseUrl,
      )
    : runPostToolUseFailureHooks(
        toolUseContext,
        tool,
        toolUseID,
        messageId,
        processedInput,
        content,
        isInterrupt,
        requestId,
        mcpServerType,
        mcpServerBaseUrl,
      )
  for await (const hookResult of failureHooks) {
    hookMessages.push(hookResult)
  }

  return [
    {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: withRepeatedFailureHint(
              content,
              tool.name,
              input,
              toolUseContext,
              isInterrupt,
            ) +
              (inputNote ?? '') +
              (ownWrites.note === null ? '' : `\n\n${ownWrites.note}`) +
              (isInterrupt || !adviceNote ? '' : adviceNote),
            is_error: true,
            tool_use_id: toolUseID,
          },
        ],
        toolUseResult: `Error: ${content}`,
        mcpMeta: toolUseContext.agentId
          ? undefined
          : error instanceof
              McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
            ? error.mcpMeta
            : undefined,
        sourceToolAssistantUUID: assistantMessage.uuid,
        permissionDecision: permissionRecord,
        refreshedFiles: ownWrites.changed.length > 0 ? [...ownWrites.changed] : undefined,
      }),
    },
    ...hookMessages,
  ]
}
