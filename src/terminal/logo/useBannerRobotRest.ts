import { useEffect, useRef } from 'react'
import { getLastInteractionTime } from 'src/platform/bootstrap/state.js'
import { logError } from 'src/shared/log.js'
import { type RobotMood, setBannerRobotMood } from 'src/terminal/logo/bannerRobot.js'

// The banner robot dozes off once nobody has touched the terminal for a while
// and nothing is running, and wakes on the next key or the next query. Only
// numbers are compared on each check: the robot's loop is re-sent when its
// mood changes, and nothing re-renders.

export const ROBOT_REST_AFTER_MS = 3 * 60_000
// Awake, a check every 10 s is plenty; asleep, every second, so a key wakes
// it at once (the interaction time is stamped on the render after a key).
const CHECK_AWAKE_MS = 10_000
const CHECK_ASLEEP_MS = 1_000

export function robotMood(
  idleForMs: number,
  isLoading: boolean,
  restAfterMs: number = ROBOT_REST_AFTER_MS,
): RobotMood {
  return !isLoading && idleForMs >= restAfterMs ? 'asleep' : 'awake'
}

export type RobotRestDeps = {
  now: () => number
  lastInteraction: () => number
  setMood: (mood: RobotMood) => Promise<void>
  restAfterMs?: number
  checkAwakeMs?: number
  checkAsleepMs?: number
}

const DEFAULT_DEPS: RobotRestDeps = {
  now: Date.now,
  lastInteraction: getLastInteractionTime,
  setMood: setBannerRobotMood,
}

/** Put the banner robot to sleep and wake it, from the REPL's loading state. */
export function useBannerRobotRest(
  isLoading: boolean,
  deps: RobotRestDeps = DEFAULT_DEPS,
): void {
  const loading = useRef(isLoading)
  loading.current = isLoading

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const check = (): void => {
      const mood = robotMood(
        deps.now() - deps.lastInteraction(),
        loading.current,
        deps.restAfterMs,
      )
      deps.setMood(mood).catch(logError)
      timer = setTimeout(
        check,
        mood === 'asleep' ? (deps.checkAsleepMs ?? CHECK_ASLEEP_MS) : (deps.checkAwakeMs ?? CHECK_AWAKE_MS),
      )
    }
    timer = setTimeout(check, deps.checkAwakeMs ?? CHECK_AWAKE_MS)
    return () => clearTimeout(timer)
  }, [deps])

  // A query starting wakes it now, not at the next check.
  useEffect(() => {
    if (isLoading) deps.setMood('awake').catch(logError)
  }, [isLoading, deps])
}
