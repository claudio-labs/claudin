import { useEffect, useRef, useState } from 'react'
import { getLastInteractionTime } from 'src/platform/bootstrap/state.js'
import { logError } from 'src/shared/log.js'
import { fetchPrStack, needsRebase, type PrStack, setKnownStack } from 'src/vcs/stack/prStack.js'

/** A stack changes when a PR merges or a layer is pushed, not by the second. */
const STACKED_POLL_MS = 60_000
const UNSTACKED_POLL_MS = 5 * 60_000
/** Turns that start and end within this ask once. */
const MIN_INTERVAL_MS = 5_000
const IDLE_STOP_MS = 60 * 60_000 // as usePrStatus

export type PrStackState = { stack: PrStack; needsRebase: boolean }

/**
 * The stack of the current branch's pull request, for the prompt's badge.
 *
 * Beside usePrStatus rather than inside it: that one polls every 2 s and turns
 * itself off for good when a fetch is slow, and a second request would double
 * both. Asks when the PR changes, when a turn starts or ends (a turn is what
 * pushes and rebases), and once a minute.
 */
export function usePrStack(
  prUrl: string | null,
  branch: string,
  isLoading: boolean,
): PrStackState | null {
  const [state, setState] = useState<PrStackState | null>(null)
  const lastFetchRef = useRef({ prUrl: '', at: 0 })

  useEffect(() => {
    if (!prUrl || !branch) {
      setState(null)
      setKnownStack(branch ? { branch, stack: null, needsRebase: false } : null)
      return
    }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const poll = async (): Promise<void> => {
      if (Date.now() - getLastInteractionTime() >= IDLE_STOP_MS) return
      lastFetchRef.current = { prUrl, at: Date.now() }
      const stack = await fetchPrStack(prUrl)
      const behind = stack ? await needsRebase(stack) : false
      if (cancelled) return
      if (stack !== undefined) {
        setKnownStack({ branch, stack, needsRebase: behind })
        setState(stack ? { stack, needsRebase: behind } : null)
      }
      timer = setTimeout(run, stack ? STACKED_POLL_MS : UNSTACKED_POLL_MS)
    }
    const run = (): void => {
      poll().catch(logError)
    }

    const last = lastFetchRef.current
    const elapsed = last.prUrl === prUrl ? Date.now() - last.at : MIN_INTERVAL_MS
    // Another branch's stack is not this one's, not even until the answer.
    if (last.prUrl !== prUrl) setState(null)
    if (elapsed >= MIN_INTERVAL_MS) run()
    else timer = setTimeout(run, MIN_INTERVAL_MS - elapsed)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [prUrl, branch, isLoading])

  return state
}
