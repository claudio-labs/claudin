// Input preparation of a tool call (schema parse, clip-stub echo, resolveInput, validateInput), moved out of toolExecution.ts.
import type { core } from 'zod/v4'
import type { ResolvedInput, Tool, ToolUseContext } from 'src/tools/Tool.js'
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
import { recordFromVerdict } from 'src/permissions/toolPermission/permissionLogging.js'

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

/**
 * A number above the maximum its schema states runs at that maximum, and the
 * result says so. Census 12-18 W2: WaitFor `timeout_s: 2700` (max 1800) and
 * TaskOutput `timeout: 900000` (max 600000) were the only `too_big` errors in
 * 21k calls, and each cost a call to send the same request again.
 *
 * Only when EVERY issue is such a number on a top-level key: a call wrong in
 * any other way is reported whole, as before. An exclusive maximum is no value
 * to run at, and `.int()`'s safe-integer bound (origin "int") is zod's, not
 * the tool's. The schema the model sees keeps its `maximum`, and the
 * transcript keeps what the model sent. toolCallPrep.clamp.test.ts holds the
 * guard this leans on: every numeric maximum in the tool pool is a timeout.
 */
export function clampToMaximum(
  input: Record<string, unknown>,
  issues: readonly core.$ZodIssue[],
): { input: Record<string, unknown>; note: string } | null {
  if (issues.length === 0) return null
  const clamped = { ...input }
  const fields: string[] = []
  for (const issue of issues) {
    if (issue.code !== 'too_big' || issue.origin !== 'number' || issue.inclusive !== true) return null
    const key = issue.path.length === 1 ? issue.path[0] : undefined
    if (typeof key !== 'string' || typeof issue.maximum !== 'number' || !Object.hasOwn(input, key)) return null
    fields.push(`${key} ${String(input[key])} is above its maximum ${issue.maximum} — ran with ${issue.maximum}`)
    clamped[key] = issue.maximum
  }
  return { input: clamped, note: `(${fields.join('; ')}.)` }
}

export async function prepareToolCall(
  tool: Tool,
  toolUseID: string,
  input: { [key: string]: boolean | string | number },
  toolUseContext: ToolUseContext,
  assistantMessage: AssistantMessage,
): Promise<MessageUpdateLazy[] | { resolvedInput: Record<string, unknown>; note?: string }> {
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
  let parsedInput = tool.inputSchema.safeParse(input)
  // A number above its maximum runs at the maximum (clampToMaximum); the
  // note goes with the result. `input` itself is left as sent.
  let clampNote: string | undefined
  if (!parsedInput.success) {
    const clamp = clampToMaximum(input, parsedInput.error.issues)
    const reparsed = clamp && tool.inputSchema.safeParse(clamp.input)
    if (clamp && reparsed?.success) {
      logForDebugging(`${tool.name} input clamped: ${clamp.note}`)
      parsedInput = reparsed
      clampNote = clamp.note
    }
  }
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
  // transcript keeps what the model sent. The call's id goes with it, as it
  // does to call(): a tool keeping something aside between the two keys it so.
  const resolution: ResolvedInput<Record<string, unknown>> = tool.resolveInput
    ? await tool.resolveInput(parsedInput.data, { ...toolUseContext, toolUseId: toolUseID })
    : { ok: true, input: parsedInput.data }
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
          permissionDecision: resolution.denied && recordFromVerdict({
            behavior: 'deny',
            message: resolution.message,
            decisionReason: { type: 'other', reason: resolution.message },
          }),
        }),
      },
    ]
  }
  const resolvedInput = resolution.input
  const note = [clampNote, resolution.note].filter(Boolean).join(' ') || undefined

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
          permissionDecision: isValidCall.deniedBy && recordFromVerdict({
            behavior: 'deny',
            message: isValidCall.message,
            decisionReason: { type: 'rule', rule: isValidCall.deniedBy },
          }),
        }),
      },
    ]
  }
  return { resolvedInput, note }
}
