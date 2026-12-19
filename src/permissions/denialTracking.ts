/**
 * Denial tracking infrastructure for permission classifiers.
 * Tracks consecutive denials and total denials to determine
 * when to fall back to prompting.
 */

export type DenialTrackingState = {
  consecutiveDenials: number
  totalDenials: number
  /** Classifier decisions in a row that ran past their time budget. Only an
   *  answer from the classifier ends the streak; absent (or undefined) at 0. */
  consecutiveTimeouts?: number
}

export const DENIAL_LIMITS = {
  maxConsecutive: 3,
  maxTotal: 20,
  /** From this many timeouts in a row, a timeout asks the user instead of denying. */
  maxConsecutiveTimeouts: 3,
} as const

export function createDenialTrackingState(): DenialTrackingState {
  return {
    consecutiveDenials: 0,
    totalDenials: 0,
  }
}

export function recordDenial(state: DenialTrackingState): DenialTrackingState {
  return {
    ...state,
    consecutiveDenials: state.consecutiveDenials + 1,
    totalDenials: state.totalDenials + 1,
  }
}

export function recordSuccess(state: DenialTrackingState): DenialTrackingState {
  if (state.consecutiveDenials === 0) return state // No change needed
  return {
    ...state,
    consecutiveDenials: 0,
  }
}

export function recordTimeout(state: DenialTrackingState): DenialTrackingState {
  return { ...state, consecutiveTimeouts: (state.consecutiveTimeouts ?? 0) + 1 }
}

/**
 * The classifier answered (allowed or blocked): a timeout streak is over.
 * Not part of recordSuccess, which also runs for allows that never reached
 * the classifier — an allowlisted Read between two timeouts says nothing about
 * whether it answers. Undefined rather than deleted, so a sub-agent's local
 * state, which persistDenialState merges with Object.assign, loses it too.
 */
export function recordClassifierAnswer(state: DenialTrackingState): DenialTrackingState {
  if (!state.consecutiveTimeouts) return state
  return { ...state, consecutiveTimeouts: undefined }
}

export function shouldFallbackToPrompting(state: DenialTrackingState): boolean {
  return (
    state.consecutiveDenials >= DENIAL_LIMITS.maxConsecutive ||
    state.totalDenials >= DENIAL_LIMITS.maxTotal
  )
}
