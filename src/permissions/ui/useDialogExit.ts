import { useCallback, useEffect, useRef, useState } from 'react'

/** Images already read are converted in less than this. */
const SHOW_WAIT_AFTER_MS = 150

/**
 * The way out of a dialog that sends pasted images, which takes a while. The
 * keys pressed meanwhile can start another one, and Esc can close the dialog:
 * only the last one started goes through, and none once the dialog is gone. A
 * second `onDone` takes the next dialog off the queue, and its request is never
 * answered. The queue cannot tell them apart by `toolUseID`: some providers
 * number the calls of each agent from 0.
 */
export function useDialogExit(): {
  /** It is taking long enough to say so, and to stop taking keys. */
  isWaiting: boolean
  /** `prepare` gets everything ready and returns what closes the dialog. */
  leave: (prepare: () => Promise<() => void>) => Promise<void>
} {
  const lastExit = useRef(0)
  const [isWaiting, setIsWaiting] = useState(false)
  useEffect(
    () => () => {
      lastExit.current++
    },
    [],
  )

  const leave = useCallback(async (prepare: () => Promise<() => void>) => {
    const exit = ++lastExit.current
    const isLast = () => exit === lastExit.current
    const wait = setTimeout(() => {
      if (isLast()) setIsWaiting(true)
    }, SHOW_WAIT_AFTER_MS)
    try {
      const close = await prepare()
      if (isLast()) close()
    } finally {
      clearTimeout(wait)
      if (isLast()) setIsWaiting(false)
    }
  }, [])

  return { isWaiting, leave }
}
