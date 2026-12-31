import { memoizeByItems } from 'src/shared/data/memoize.js'
import type { AttachmentMessage, RenderableMessage } from 'src/shared/types/message.js'

function isTeammateShutdownAttachment(
  msg: RenderableMessage,
): msg is AttachmentMessage {
  return (
    msg.type === 'attachment' &&
    msg.attachment.type === 'task_status' &&
    msg.attachment.taskType === 'in_process_teammate' &&
    msg.attachment.status === 'completed'
  )
}

// The same attachments give the same object, so a row's memo can tell.
const batchOf = memoizeByItems<RenderableMessage, RenderableMessage>()

/**
 * Collapses consecutive in-process teammate shutdown task_status attachments
 * into a single `teammate_shutdown_batch` attachment with a count.
 */
export function collapseTeammateShutdowns(
  messages: RenderableMessage[],
): RenderableMessage[] {
  const result: RenderableMessage[] = []
  let i = 0

  while (i < messages.length) {
    const msg = messages[i]!
    if (isTeammateShutdownAttachment(msg)) {
      const run: RenderableMessage[] = []
      while (
        i < messages.length &&
        isTeammateShutdownAttachment(messages[i]!)
      ) {
        run.push(messages[i++]!)
      }
      if (run.length === 1) {
        result.push(msg)
      } else {
        result.push(
          batchOf(run, () => ({
            type: 'attachment',
            uuid: msg.uuid,
            timestamp: msg.timestamp,
            attachment: {
              type: 'teammate_shutdown_batch',
              count: run.length,
            },
          })),
        )
      }
    } else {
      result.push(msg)
      i++
    }
  }

  return result
}
