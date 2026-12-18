import { useMemo } from 'react'
import { stringWidth } from 'src/terminal/ink/stringWidth.js'
import { type DOMElement, useAnimationFrame } from 'src/terminal/ink.js'
import { useReducedMotion } from 'src/terminal/hooks/useReducedMotion.js'
import type { SpinnerMode } from 'src/terminal/spinner/types.js'

export function useShimmerAnimation(
  mode: SpinnerMode,
  message: string,
  isStalled: boolean,
): [ref: (element: DOMElement | null) => void, glimmerIndex: number] {
  const glimmerSpeed = mode === 'requesting' ? 50 : 200
  // Pass null when stalled (or under reduced motion, which shows no glimmer)
  // to unsubscribe from the clock — otherwise the setInterval keeps firing
  // at 20fps even when the shimmer isn't visible.
  // Notably, if the caller never attaches `ref` (e.g. conditional JSX),
  // useTerminalViewport stays at its initial isVisible:true and the
  // viewport-pause never kicks in, so this is the only stop mechanism.
  const reducedMotion = useReducedMotion()
  const still = isStalled || reducedMotion
  const [ref, time] = useAnimationFrame(still ? null : glimmerSpeed)
  const messageWidth = useMemo(() => stringWidth(message), [message])

  if (still) {
    return [ref, -100]
  }

  const cyclePosition = Math.floor(time / glimmerSpeed)
  const cycleLength = messageWidth + 20

  if (mode === 'requesting') {
    return [ref, (cyclePosition % cycleLength) - 10]
  }
  return [ref, messageWidth + 10 - (cyclePosition % cycleLength)]
}
