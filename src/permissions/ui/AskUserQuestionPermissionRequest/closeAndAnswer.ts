import type { ToolUseConfirm } from 'src/permissions/ui/PermissionRequest.js'
import { logError } from 'src/shared/log.js'

/**
 * Closes the dialog and answers its request once `prepare` is done, which can
 * take a while: the images of the answer may still be being read.
 *
 * In that order, because a dialog has to close on the key that answers it. One
 * that waited for its images closed under whatever was typed next, and the keys
 * after that went to the request behind it. They approved a command.
 */
export async function closeAndAnswer(
  request: ToolUseConfirm,
  onDone: () => void,
  prepare: () => Promise<() => void>,
): Promise<void> {
  const stop = () => request.onAbort()
  const prepared = prepare().catch(error => {
    logError(error)
    return stop
  })
  // Keys read together with Enter are still this dialog's.
  await null
  onDone()

  // With no dialog up, Esc stops the turn, and the request ends with it. One
  // that came from another process has no turn here.
  const signal: AbortSignal | undefined = request.toolUseContext.abortController?.signal
  const stopped = new Promise<() => void>(resolve => {
    if (signal?.aborted) resolve(stop)
    signal?.addEventListener('abort', () => resolve(stop), { once: true })
  })
  const answer = await Promise.race([prepared, stopped])
  answer()
}
