import { useCallback, useState } from 'react'

/** Images already read are converted in less than this. */
const SAY_SO_AFTER_MS = 150

type Answer = { hasImages: boolean }

/**
 * The answer on its way to each request, by the callback that takes it. Not in
 * the dialog, which ctrl+o takes off the screen and brings back as a new one.
 */
const onTheirWay = new WeakMap<object, Answer>()

/**
 * Sends the answer to a request once its pasted images are ready. The dialog
 * stays up until then, and a key pressed in it takes the answer back: were it
 * to close under someone typing, the next keys would go to the dialog behind
 * it, and could approve a command.
 */
export function useSendAnswer(request: object): {
  /** It is taking long enough to say so. */
  isReadingImages: boolean
  /** `prepare` waits for the images and returns what delivers the answer. */
  send: (hasImages: boolean, prepare: () => Promise<() => void>) => Promise<void>
  takeBack: () => void
} {
  const [isReadingImages, setIsReadingImages] = useState(() => onTheirWay.get(request)?.hasImages ?? false)

  const takeBack = useCallback(() => {
    // Without images it is there before the next key is read.
    if (onTheirWay.get(request)?.hasImages) onTheirWay.delete(request)
    setIsReadingImages(false)
  }, [request])

  const send = useCallback(
    async (hasImages: boolean, prepare: () => Promise<() => void>) => {
      const answer = { hasImages }
      const isOnItsWay = () => onTheirWay.get(request) === answer
      onTheirWay.set(request, answer)
      const saySo = setTimeout(() => {
        if (isOnItsWay()) setIsReadingImages(true)
      }, SAY_SO_AFTER_MS)
      try {
        const deliver = await prepare()
        if (isOnItsWay()) deliver()
      } finally {
        clearTimeout(saySo)
        if (isOnItsWay()) {
          onTheirWay.delete(request)
          setIsReadingImages(false)
        }
      }
    },
    [request],
  )

  return { isReadingImages, send, takeBack }
}
