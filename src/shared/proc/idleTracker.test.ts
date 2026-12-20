import { describe, expect, test } from 'bun:test'
import { createIdleTracker, sampleCadenceFor } from 'src/shared/proc/idleTracker.js'
import type { TreeSnapshot } from 'src/shared/proc/treeActivity.js'

const PID = 4242

/**
 * A tracker on a hand-moved clock, with a sampler that answers from a script:
 * each call takes the next snapshot (the last one repeats), `null` meaning the
 * tree cannot be sampled. `settle` lets a sample's promise land.
 */
function harness(opts: {
  idleMs: number
  sampleEveryMs: number
  snapshots?: Array<TreeSnapshot | null>
  sampleTree?: (pid: number) => Promise<TreeSnapshot | null>
}) {
  let clock = 0
  const sampled: number[] = []
  const script = opts.snapshots ?? [null]
  const tracker = createIdleTracker({
    idleMs: opts.idleMs,
    sampleEveryMs: opts.sampleEveryMs,
    now: () => clock,
    sampleTree:
      opts.sampleTree ??
      (async pid => {
        sampled.push(clock)
        return script[Math.min(sampled.length - 1, script.length - 1)] ?? null
      }),
  })
  return {
    tracker,
    sampled,
    at(ms: number) {
      clock = ms
    },
    async settle() {
      await Bun.sleep(0)
    },
  }
}

const tree = (cpu: number, extra: Array<[number, number]> = []): TreeSnapshot => new Map([[PID, cpu], ...extra])

describe('sampleCadenceFor', () => {
  test('a quarter of the idle limit, between one and fifteen seconds', () => {
    expect(sampleCadenceFor(20_000)).toBe(5_000)
    expect(sampleCadenceFor(3_000)).toBe(1_000)
    expect(sampleCadenceFor(180_000)).toBe(15_000)
    expect(sampleCadenceFor(0)).toBe(1_000)
  })
})

describe('createIdleTracker', () => {
  test('the first tick counts as output, and output that grows resets the silence', () => {
    const h = harness({ idleMs: 10_000, sampleEveryMs: 1_000 })
    h.at(500)
    expect(h.tracker.tick(0, undefined)).toEqual({ silentMs: 0, working: false, stall: null })
    h.at(900)
    expect(h.tracker.tick(0, undefined).silentMs).toBe(400)
    h.at(1_200)
    expect(h.tracker.tick(12, undefined).silentMs).toBe(0)
  })

  test('where the tree cannot be sampled, silence alone is the verdict, and it says so', async () => {
    const h = harness({ idleMs: 3_000, sampleEveryMs: 1_000, snapshots: [null] })
    h.at(0)
    h.tracker.tick(5, PID)
    for (const t of [1_000, 2_000]) {
      h.at(t)
      expect(h.tracker.tick(5, PID).stall).toBeNull()
      await h.settle()
    }
    h.at(3_000)
    expect(h.tracker.tick(5, PID).stall).toEqual({ silentMs: 3_000 })
    expect(h.sampled.length).toBeGreaterThan(0)
  })

  test('a silent tree found idle stalls with the time CPU and output were both quiet', async () => {
    const h = harness({ idleMs: 3_000, sampleEveryMs: 1_000, snapshots: [tree(5)] })
    h.at(0)
    h.tracker.tick(5, PID)
    for (const t of [1_000, 2_000]) {
      h.at(t)
      h.tracker.tick(5, PID)
      await h.settle()
    }
    h.at(3_000)
    expect(h.tracker.tick(5, PID)).toEqual({
      silentMs: 3_000,
      working: false,
      stall: { silentMs: 3_000, cpuIdleMs: 3_000 },
    })
  })

  test('a silent tree that keeps working is never idle, and reads as working', async () => {
    let cpu = 0
    const h = harness({
      idleMs: 3_000,
      sampleEveryMs: 1_000,
      sampleTree: async () => tree((cpu += 2)),
    })
    h.at(0)
    h.tracker.tick(5, PID)
    let last = h.tracker.tick(5, PID)
    for (let t = 1_000; t <= 10_000; t += 1_000) {
      h.at(t)
      last = h.tracker.tick(5, PID)
      expect(last.stall).toBeNull()
      await h.settle()
    }
    expect(last.silentMs).toBe(10_000)
    expect(last.working).toBe(true)
  })

  test('a process that appears is work even when no pid gained CPU', async () => {
    let n = 0
    const h = harness({
      idleMs: 3_000,
      sampleEveryMs: 1_000,
      // A short job each time: a new pid in every sample.
      sampleTree: async () => tree(1, [[10_000 + n++, 0]]),
    })
    h.at(0)
    h.tracker.tick(5, PID)
    for (let t = 1_000; t <= 6_000; t += 1_000) {
      h.at(t)
      expect(h.tracker.tick(5, PID).stall).toBeNull()
      await h.settle()
    }
  })

  test('output after an idle comparison takes the CPU verdict back: the next stall rests on silence', async () => {
    const snapshots: Array<TreeSnapshot | null> = [tree(5), tree(5), null]
    const h = harness({ idleMs: 3_000, sampleEveryMs: 1_000, snapshots })
    h.at(0)
    h.tracker.tick(5, PID)
    for (const t of [1_000, 2_000]) {
      h.at(t)
      h.tracker.tick(5, PID)
      await h.settle()
    }
    // The tree was seen idle; then a line arrives, and sampling stops working.
    h.at(2_500)
    h.tracker.tick(9, PID)
    for (const t of [3_500, 4_500]) {
      h.at(t)
      h.tracker.tick(9, PID)
      await h.settle()
    }
    h.at(5_500)
    expect(h.tracker.tick(9, PID).stall).toEqual({ silentMs: 3_000 })
  })

  test('samples only after sampleEveryMs of silence, at most that often, one at a time, and only with a pid', async () => {
    let release: (snapshot: TreeSnapshot | null) => void = () => {}
    const calls: number[] = []
    let clock = 0
    const tracker = createIdleTracker({
      idleMs: 60_000,
      sampleEveryMs: 1_000,
      now: () => clock,
      sampleTree: pid => {
        calls.push(pid)
        return new Promise(resolve => {
          release = resolve
        })
      },
    })
    tracker.tick(5, PID)
    clock = 999
    tracker.tick(5, PID)
    expect(calls).toEqual([])
    clock = 1_000
    tracker.tick(5, undefined)
    expect(calls).toEqual([])
    tracker.tick(5, PID)
    expect(calls).toEqual([PID])
    // In flight: nothing more, however long it takes.
    clock = 5_000
    tracker.tick(5, PID)
    expect(calls).toHaveLength(1)
    release(tree(1))
    await Bun.sleep(0)
    clock = 5_500
    tracker.tick(5, PID)
    expect(calls).toHaveLength(2)
    release(tree(1))
    await Bun.sleep(0)
    // Not again until sampleEveryMs after the last one.
    clock = 6_400
    tracker.tick(5, PID)
    expect(calls).toHaveLength(2)
    clock = 6_500
    tracker.tick(5, PID)
    expect(calls).toHaveLength(3)
  })

  // Late on the clock, the last sample is long ago: only the silence keeps a
  // tick right after new output from sampling.
  test('a tick right after new output does not sample, however long since the last sample', () => {
    const calls: number[] = []
    let clock = 100_000
    const tracker = createIdleTracker({
      idleMs: 60_000,
      sampleEveryMs: 1_000,
      now: () => clock,
      sampleTree: async pid => {
        calls.push(pid)
        return tree(1)
      },
    })
    tracker.tick(5, PID)
    expect(calls).toEqual([])
    clock = 100_500
    tracker.tick(9, PID)
    expect(calls).toEqual([])
    clock = 101_499
    tracker.tick(9, PID)
    expect(calls).toEqual([])
    clock = 101_500
    tracker.tick(9, PID)
    expect(calls).toEqual([PID])
  })

  test('a sampler that throws is logged, and sampling goes on', async () => {
    let calls = 0
    const h = harness({
      idleMs: 60_000,
      sampleEveryMs: 1_000,
      sampleTree: async () => {
        calls++
        throw new Error('ps exploded')
      },
    })
    h.at(0)
    h.tracker.tick(5, PID)
    h.at(1_000)
    h.tracker.tick(5, PID)
    await h.settle()
    h.at(2_000)
    h.tracker.tick(5, PID)
    await h.settle()
    expect(calls).toBe(2)
  })
})
