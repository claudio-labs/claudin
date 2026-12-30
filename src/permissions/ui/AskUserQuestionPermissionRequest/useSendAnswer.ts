import { useCallback, useRef, useState } from 'react'

/** Images already read are converted in less than this. */
const SAY_SO_AFTER_MS = 150

/**
 * Sends the answer once its pasted images are ready. The dialog stays up until
 * then, so the answer can be changed and sent again: only the last one sent
 * goes through. One given up with Esc goes nowhere, as a request is answered
 * once.
 */
export function useSendAnswer(): {
  /** It is taking long enough to say so. */
  isReadingImages: boolean
  /** `prepare` waits for the images and returns what delivers the answer. */
  send: (prepare: () => Promise<() => void>) => Promise<void>
} {
  const lastSent = useRef(0)
  const [isReadingImages, setIsReadingImages] = useState(false)

  const send = useCallback(async (prepare: () => Promise<() => void>) => {
    const sent = ++lastSent.current
    const isLast = () => sent === lastSent.current
    const saySo = setTimeout(() => {
      if (isLast()) setIsReadingImages(true)
    }, SAY_SO_AFTER_MS)
    try {
      const deliver = await prepare()
      if (isLast()) deliver()
    } finally {
      clearTimeout(saySo)
      if (isLast()) setIsReadingImages(false)
    }
  }, [])

  return { isReadingImages, send }
}
