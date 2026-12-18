import { type DOMElement, useAnimationFrame } from 'src/terminal/ink.js'
import {
  type AppState,
  useAppStateMaybeOutsideOfProvider,
} from 'src/terminal/state/AppState.js'

// Outside an AppStateProvider there is no setting to read, so motion stays on
// (ToolStatusIcon reads it the same way).
const selectReducedMotion = (s: AppState) => s.settings.prefersReducedMotion

/** The user's `prefersReducedMotion` setting. */
export function useReducedMotion(): boolean {
  return useAppStateMaybeOutsideOfProvider(selectReducedMotion) ?? false
}

/**
 * `useAnimationFrame` for decorative motion: with reduced motion on it never
 * subscribes to the clock, so the time — and the caller's frame — holds.
 */
export function useMotionFrame(
  intervalMs: number | null,
): [ref: (element: DOMElement | null) => void, time: number] {
  const reduced = useReducedMotion()
  return useAnimationFrame(reduced ? null : intervalMs)
}
