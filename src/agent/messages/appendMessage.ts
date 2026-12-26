import { isEphemeralToolProgress } from 'src/sessions/pure/typeGuards.js'
import type { Message } from 'src/shared/types/message.js'

/**
 * A conversation with one more message. A progress tick takes the place of the
 * last one of its call instead: a shell or a wait ticks once a second and only
 * the last tick is drawn, so appending them piles up thousands of dead entries
 * (13k+, and 120MB of sleep_progress transcript lines, observed). Parallel
 * calls tick in turn, so that last one is somewhere in the run of ticks the
 * conversation ends with. agent_progress, hook_progress and skill_progress are
 * no ticks. Always a new array.
 */
export function appendMessage(messages: readonly Message[], message: Message): Message[] {
  if (message.type === 'progress' && isEphemeralToolProgress(message.data.type)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const previous = messages[i]!
      if (previous.type !== 'progress' || !isEphemeralToolProgress(previous.data.type)) break
      if (previous.parentToolUseID === message.parentToolUseID && previous.data.type === message.data.type) {
        return messages.with(i, message)
      }
    }
  }
  return [...messages, message]
}
