import type { Message } from 'src/shared/types/message.js'

/**
 * The calls of a conversation with no result yet. For an agent these are the
 * ones that run: a teammate records them the same way (inProcessRunner.ts), a
 * local agent keeps no record.
 */
export function unresolvedToolUseIDs(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.type !== 'assistant' && message.type !== 'user') continue
    const { content } = message.message
    if (typeof content === 'string') continue
    for (const block of content) {
      if (block.type === 'tool_use') ids.add(block.id)
      else if (block.type === 'tool_result') ids.delete(block.tool_use_id)
    }
  }
  return ids
}
