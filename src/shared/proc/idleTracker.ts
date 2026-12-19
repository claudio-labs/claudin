import { logError } from 'src/shared/log.js'
import { hasActivity, sampleProcessTree, type TreeSnapshot } from 'src/shared/proc/treeActivity.js'

/**
 * Is a silent command stuck, or working without printing? The rule exists once
 * and has two users: the Build tool stops a build it finds idle, and a Bash
 * command that went to the background without being asked gets one notice
 * (LocalShellTask.tsx), and nothing is stopped.
 *
 * Idle means silent AND not working: no new output, and no CPU used or process
 * started in the command's tree (treeActivity.ts), both for `idleMs`. Once the
 * output stops, the tree is sampled every `sampleEveryMs`; a sample showing work
 * counts exactly as a new line of output does. Where the tree cannot be sampled
 * the verdict rests on silence alone, and says so: `cpuIdleMs` is set only when
 * a comparison made since the last sign of work found the tree idle.
 *
 * Pure core: the clock and the sampler are injected, and nothing here runs a
 * timer — the caller ticks it, as often as it likes.
 */

/**
 * The slowest a silent tree is sampled. Four samples fit in any idle limit at or
 * above a minute, so a compiler that is busy but quiet is seen working well
 * before the limit; a shorter limit samples proportionally faster.
 */
const MAX_SAMPLE_EVERY_MS = 15_000
const MIN_SAMPLE_EVERY_MS = 1_000

export type IdleStall = {
  /** How long the output had been frozen. */
  silentMs: number
  /** Set only when a sample found the tree idle: how long output AND CPU had been quiet. */
  cpuIdleMs?: number
}

export type IdleTick = {
  /** How long the output has been frozen. */
  silentMs: number
  /** The tree did work after the output last changed: silent, but busy. */
  working: boolean
  /** Set once output and CPU have both been quiet for `idleMs`. */
  stall: IdleStall | null
}

export type IdleTrackerOptions = {
  idleMs: number
  sampleEveryMs: number
  /** Injected by tests; production reads the wall clock. */
  now?: () => number
  /** Injected by tests; production samples the real tree. */
  sampleTree?: (rootPid: number) => Promise<TreeSnapshot | null>
}

export type IdleTracker = {
  /**
   * Feed the size of the output so far and the pid whose tree may be sampled
   * (undefined while it is not known yet). The first tick counts as output.
   */
  tick(outputSize: number, rootPid: number | undefined): IdleTick
}

/** How often a silent tree is sampled for an idle limit: a quarter of it, within 1–15 s. */
export function sampleCadenceFor(idleMs: number): number {
  return Math.min(MAX_SAMPLE_EVERY_MS, Math.max(MIN_SAMPLE_EVERY_MS, Math.floor(idleMs / 4)))
}

export function createIdleTracker(opts: IdleTrackerOptions): IdleTracker {
  const { idleMs, sampleEveryMs } = opts
  const now = opts.now ?? Date.now
  const sampleTree = opts.sampleTree ?? sampleProcessTree

  let lastSize = -1
  let lastChangeAt = now()
  // `cpuWatched` means a comparison made since the last sign of work (output or
  // CPU) found the tree idle — only then can a stall say the CPU was idle rather
  // than merely that the output was.
  let lastCpuAt = 0
  let lastSampleAt = 0
  let lastSnapshot: TreeSnapshot | null = null
  let sampling = false
  let cpuWatched = false

  const sample = (pid: number) => {
    sampling = true
    lastSampleAt = now()
    void sampleTree(pid)
      .then(snapshot => {
        if (!snapshot) return
        if (lastSnapshot) {
          if (hasActivity(lastSnapshot, snapshot)) {
            lastCpuAt = now()
            cpuWatched = false
          } else {
            cpuWatched = true
          }
        }
        lastSnapshot = snapshot
      })
      .catch(e => logError(`process-tree sample failed — ${String(e)}`))
      .finally(() => {
        sampling = false
      })
  }

  return {
    tick(outputSize, rootPid) {
      const at = now()
      if (outputSize !== lastSize) {
        lastSize = outputSize
        lastChangeAt = at
        cpuWatched = false
      }
      const silentMs = at - lastChangeAt
      const quietMs = at - Math.max(lastChangeAt, lastCpuAt)
      const working = lastCpuAt > lastChangeAt
      if (quietMs >= idleMs) {
        return { silentMs, working, stall: cpuWatched ? { silentMs, cpuIdleMs: quietMs } : { silentMs } }
      }
      if (rootPid !== undefined && !sampling && silentMs >= sampleEveryMs && at - lastSampleAt >= sampleEveryMs) {
        sample(rootPid)
      }
      return { silentMs, working, stall: null }
    },
  }
}
