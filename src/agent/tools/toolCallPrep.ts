// Input preparation of a tool call (schema parse, clip-stub echo, resolveInput, validateInput), moved out of toolExecution.ts.
import type { Tool, ToolUseContext } from 'src/tools/Tool.js'
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js'
import { TOOL_SEARCH_TOOL_NAME } from 'src/tools/ToolSearchTool/prompt.js'
import type { AssistantMessage, Message } from 'src/shared/types/message.js'
import { logForDebugging } from 'src/shared/debug.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { clipStubEchoRefusal } from 'src/agent/tools/clipStubEcho.js'
import { formatZodValidationError, strayParameterHint } from 'src/agent/tools/toolErrors.js'
import { isUnloadedDeferredTool } from 'src/agent/tools/toolSearch.js'
import { withRepeatedFailureHint } from 'src/agent/tools/toolHints.js'
import { unparsedToolInputError, unparsedToolInputOf } from 'src/agent/tools/unparsedToolInput.js'
import type { MessageUpdateLazy } from 'src/agent/tools/toolExecution.js'

/**
 * Appended to Zod errors when a deferred tool wasn't in the discovered-tool
 * set — re-runs the claude.ts schema-filter scan dispatch-time to detect the
 * mismatch. The raw Zod error ("expected array, got string") doesn't tell the
 * model to re-load the tool; this hint does. Null if the schema was sent.
 */
export function buildSchemaNotSentHint(
  tool: Tool,
  messages: Message[],
  tools: readonly { name: string }[],
): string | null {
  if (!isUnloadedDeferredTool(tool, tools, messages)) return null
  return (
    `\n\nThis tool's schema was not sent to the API — it was not in the discovered-tool set derived from message history. ` +
    `Without the schema in your prompt, typed parameters (arrays, numbers, booleans) get emitted as strings and the client-side parser rejects them. ` +
    `Load the tool first: call ${TOOL_SEARCH_TOOL_NAME} with query "select:${tool.name}", then retry this call.`
  )
}

export function getSchemaValidationErrorOverride(
  tool: Tool,
  input: unknown,
): string | null {
  if (tool.name !== SKILL_TOOL_NAME || !input || typeof input !== 'object') {
    return null
  }

  const skill = (input as { skill?: unknown }).skill
  if (skill === undefined || skill === null) {
    return 'Missing skill name. Pass the slash command name as the skill parameter (e.g., skill: "commit" for /commit, skill: "review-pr" for /review-pr).'
  }

  return null
}

export function getSchemaValidationToolUseResult(
  tool: Tool,
  input: unknown,
  fallbackMessage?: string,
): string {
  const override = getSchemaValidationErrorOverride(tool, input)
  return `InputValidationError: ${override ?? fallbackMessage ?? ''}`
}

export async function prepareToolCall(
  tool: Tool,
  toolUseID: string,
  input: { [key: string]: boolean | string | number },
  toolUseContext: ToolUseContext,
  assistantMessage: AssistantMessage,
): Promise<MessageUpdateLazy[] | { resolvedInput: Record<string, unknown> }> {
  // An input that was not JSON reached here as `{}` (normalizeContentFromAPI):
  // say so, rather than run the call with nothing or blame a parameter the
  // model did send.
  const unparsed = unparsedToolInputOf(assistantMessage, toolUseID)
  if (unparsed !== undefined) {
    const errorContent = unparsedToolInputError(unparsed, assistantMessage.message.stop_reason === 'max_tokens')
    logForDebugging(`${tool.name} tool input was not JSON (${unparsed.length} chars)`)
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>InputValidationError: ${errorContent}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `InputValidationError: ${errorContent}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }

  // Validate input types with zod (surprisingly, the model is not great at generating valid input)
  const parsedInput = tool.inputSchema.safeParse(input)
  if (!parsedInput.success) {
    const fallbackErrorContent = formatZodValidationError(tool.name, parsedInput.error)
    let errorContent =
      getSchemaValidationErrorOverride(tool, input) ?? fallbackErrorContent
    const ownerHint = strayParameterHint(
      tool,
      parsedInput.error,
      toolUseContext.options.tools,
    )
    if (ownerHint) {
      errorContent += `\n${ownerHint}`
    }

    const schemaHint = buildSchemaNotSentHint(
      tool,
      toolUseContext.messages,
      toolUseContext.options.tools,
    )
    if (schemaHint) {
      errorContent += schemaHint
    }

    logForDebugging(
      `${tool.name} tool input error: ${errorContent.slice(0, 200)}`,
    )
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: withRepeatedFailureHint(
                `<tool_use_error>InputValidationError: ${errorContent}</tool_use_error>`,
                tool.name,
                input,
                toolUseContext,
              ),
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: getSchemaValidationToolUseResult(
            tool,
            input,
            parsedInput.error.message,
          ),
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }

  // A field holding the wire placeholder of an earlier call's input
  // (clipStubEcho.ts) would write the placeholder, not the content.
  const echoedStub = clipStubEchoRefusal(parsedInput.data, tool.clearableInputFields)
  if (echoedStub !== null) {
    logForDebugging(`${tool.name} input echoes a clip stub`)
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${echoedStub}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `Error: ${echoedStub}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }

  // A tool may resolve a reference in its input to what will actually run
  // (Tool.resolveInput). Everything below sees the resolved form; the
  // transcript keeps what the model sent.
  const resolution = tool.resolveInput
    ? await tool.resolveInput(parsedInput.data, toolUseContext)
    : ({ ok: true, input: parsedInput.data } as const)
  if (!resolution.ok) {
    logForDebugging(
      `${tool.name} tool input resolution error: ${resolution.message.slice(0, 200)}`,
    )
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: withRepeatedFailureHint(
                `<tool_use_error>${resolution.message}</tool_use_error>`,
                tool.name,
                input,
                toolUseContext,
              ),
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `Error: ${resolution.message}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }
  const resolvedInput = resolution.input

  // Validate input values. Each tool has its own validation logic
  const isValidCall = await tool.validateInput?.(
    resolvedInput,
    toolUseContext,
  )
  if (isValidCall?.result === false) {
    logForDebugging(
      `${tool.name} tool validation error: ${isValidCall.message?.slice(0, 200)}`,
    )
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: withRepeatedFailureHint(
                `<tool_use_error>${isValidCall.message}</tool_use_error>`,
                tool.name,
                input,
                toolUseContext,
              ),
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `Error: ${isValidCall.message}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }
  return { resolvedInput }
}
