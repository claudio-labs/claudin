// The tool-use summary a finished tool batch starts for the next iteration, moved out of query.ts's queryLoop.
import type { ToolResultBlockParam, ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { ToolUseContext } from 'src/tools/Tool.js'
import type { AssistantMessage, AttachmentMessage, ToolUseSummaryMessage, UserMessage } from 'src/shared/types/message.js'
import { createToolUseSummaryMessage } from 'src/agent/messages/messages.js'
import { generateToolUseSummary } from 'src/agent/toolUseSummary/toolUseSummaryGenerator.js'
import type { QueryConfig } from 'src/agent/query/config.js'

type PendingToolUseSummaryDeps = {
  config: QueryConfig
  toolUseBlocks: ToolUseBlock[]
  assistantMessages: AssistantMessage[]
  toolResults: (UserMessage | AttachmentMessage)[]
  toolUseContext: ToolUseContext
}

export function startPendingToolUseSummary({
  config,
  toolUseBlocks,
  assistantMessages,
  toolResults,
  toolUseContext,
}: PendingToolUseSummaryDeps): Promise<ToolUseSummaryMessage | null> | undefined {
  let nextPendingToolUseSummary:
    | Promise<ToolUseSummaryMessage | null>
    | undefined
  if (
    config.gates.emitToolUseSummaries &&
    toolUseBlocks.length > 0 &&
    !toolUseContext.abortController.signal.aborted &&
    !toolUseContext.agentId // subagents don't surface in mobile UI — skip the Haiku call
  ) {
    // Extract the last assistant text block for context
    const lastAssistantMessage = assistantMessages.at(-1)
    let lastAssistantText: string | undefined
    if (lastAssistantMessage) {
      const textBlocks = lastAssistantMessage.message.content.filter(
        block => block.type === 'text',
      )
      if (textBlocks.length > 0) {
        const lastTextBlock = textBlocks.at(-1)
        if (lastTextBlock && 'text' in lastTextBlock) {
          lastAssistantText = lastTextBlock.text
        }
      }
    }

    // Collect tool info for summary generation
    const toolUseIds = toolUseBlocks.map(block => block.id)
    const toolInfoForSummary = toolUseBlocks.map(block => {
      // Find the corresponding tool result
      const toolResult = toolResults.find(
        result =>
          result.type === 'user' &&
          Array.isArray(result.message.content) &&
          result.message.content.some(
            content =>
              content.type === 'tool_result' &&
              content.tool_use_id === block.id,
          ),
      )
      const resultContent =
        toolResult?.type === 'user' &&
        Array.isArray(toolResult.message.content)
          ? toolResult.message.content.find(
              (c): c is ToolResultBlockParam =>
                c.type === 'tool_result' && c.tool_use_id === block.id,
            )
          : undefined
      return {
        name: block.name,
        input: block.input,
        output:
          resultContent && 'content' in resultContent
            ? resultContent.content
            : null,
      }
    })

    // Fire off summary generation without blocking the next API call
    nextPendingToolUseSummary = generateToolUseSummary({
      tools: toolInfoForSummary,
      signal: toolUseContext.abortController.signal,
      lastAssistantText,
    })
      .then(summary => {
        if (summary) {
          return createToolUseSummaryMessage(summary, toolUseIds)
        }
        return null
      })
      .catch(() => null)
  }
  return nextPendingToolUseSummary
}
