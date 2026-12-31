/**
 * The assertion that keeps a Mac awake during a turn, against a stand-in
 * `caffeinate` on PATH that logs how it was started and stays alive.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { installFakeCaffeinate, isAlive, launches, removeFakeCaffeinate, setPlatform } from 'src/platform/__testutils__/fakeCaffeinate.js'
import {
  pausePreventSleep,
  RELEASE_DELAY_MS,
  resumePreventSleep,
  startPreventSleep,
  stopPreventSleep,
} from 'src/platform/preventSleep.js'

const realSetInterval = globalThis.setInterval

/** The callbacks of every interval the module armed. */
let ticks: Array<() => void>

async function until(what: string, done: () => boolean): Promise<void> {
  for (let waited = 0; waited < 5_000; waited += 10) {
    if (done()) return
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

beforeEach(() => {
  installFakeCaffeinate()
  ticks = []
  globalThis.setInterval = ((callback: () => void) => {
    ticks.push(callback)
    return { unref() {} }
  }) as unknown as typeof setInterval
})

afterEach(() => {
  globalThis.setInterval = realSetInterval
  removeFakeCaffeinate()
})

test('one caffeinate, tied to this process, holds the whole turn', async () => {
  startPreventSleep()
  await until('the launch', () => launches().length === 1)
  const [first] = launches()
  expect(first!.args).toBe(`-i -w ${process.pid}`)

  // However long the turn runs, the process that holds the assertion stays:
  // a swap leaves an instant with none, and an idle Mac sleeps in it.
  for (const tick of ticks) tick()
  await Bun.sleep(100)
  expect(launches()).toHaveLength(1)
  expect(isAlive(first!.pid)).toBe(true)
})

test('it ends with the last piece of work, not the first', async () => {
  startPreventSleep()
  startPreventSleep()
  await until('the launch', () => launches().length === 1)
  const { pid } = launches()[0]!

  stopPreventSleep()
  await Bun.sleep(50)
  expect(isAlive(pid)).toBe(true)

  stopPreventSleep()
  await until('caffeinate to end', () => !isAlive(pid))
  expect(launches()).toHaveLength(1)
})

test('a CLI suspended with ctrl+z lets the Mac sleep, and holds it again on resume', async () => {
  startPreventSleep()
  await until('the launch', () => launches().length === 1)
  const { pid } = launches()[0]!

  pausePreventSleep()
  await until('caffeinate to end', () => !isAlive(pid))
  resumePreventSleep()
  await until('the second launch', () => launches().length === 2)
  expect(isAlive(launches()[1]!.pid)).toBe(true)

  // With no work left there is nothing to hold.
  stopPreventSleep()
  pausePreventSleep()
  resumePreventSleep()
  await Bun.sleep(50)
  expect(launches()).toHaveLength(2)
})

// An agent ends, and its report starts a turn 2.5 s later, 13 at most (64 of
// the week of 12-25). A Mac long idle sleeps in that instant if nothing holds it.
test('census 12-31: the turn an ended agent starts takes over the one that is there', async () => {
  startPreventSleep()
  await until('the first launch', () => launches().length === 1)
  stopPreventSleep()
  await Bun.sleep(50)
  startPreventSleep()
  await Bun.sleep(400)
  expect(launches()).toHaveLength(1)
  expect(isAlive(launches()[0]!.pid)).toBe(true)
  expect(RELEASE_DELAY_MS).toBeGreaterThan(13_000)
})

test('work that comes after it let go starts another', async () => {
  startPreventSleep()
  await until('the first launch', () => launches().length === 1)
  stopPreventSleep()
  await until('caffeinate to end', () => !isAlive(launches()[0]!.pid))
  startPreventSleep()
  await until('the second launch', () => launches().length === 2)
  expect(isAlive(launches()[1]!.pid)).toBe(true)
})

test('does nothing off macOS', async () => {
  setPlatform('linux')
  startPreventSleep()
  await Bun.sleep(100)
  expect(launches()).toEqual([])
})
