/**
 * The assertion that keeps a Mac awake during a turn, against a stand-in
 * `caffeinate` on PATH that logs how it was started and stays alive.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  forceStopPreventSleep,
  pausePreventSleep,
  RELEASE_DELAY_MS,
  resumePreventSleep,
  startPreventSleep,
  stopPreventSleep,
} from 'src/platform/preventSleep.js'

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const realPath = process.env.PATH
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout

let dir: string
let log: string
/** The callbacks of every interval the module armed. */
let ticks: Array<() => void>

function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
}

/** One entry per launch: the pid, then the arguments. */
function launches(): Array<{ pid: number; args: string }> {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(line => ({ pid: Number(line.split(' ')[0]), args: line.slice(line.indexOf(' ') + 1) }))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(what: string, done: () => boolean): Promise<void> {
  for (let waited = 0; waited < 5_000; waited += 10) {
    if (done()) return
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'prevent-sleep-'))
  log = join(dir, 'launches.log')
  const fake = join(dir, 'caffeinate')
  writeFileSync(fake, `#!/bin/sh\necho "$$ $*" >> '${log}'\nexec sleep 30\n`)
  chmodSync(fake, 0o755)
  process.env.PATH = `${dir}${delimiter}${realPath}`
  setPlatform('darwin')
  ticks = []
  globalThis.setInterval = ((callback: () => void) => {
    ticks.push(callback)
    return { unref() {} }
  }) as unknown as typeof setInterval
  // The wait before it lets go, cut short.
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    realSetTimeout(run, ms === RELEASE_DELAY_MS ? 200 : ms)) as typeof setTimeout
})

afterEach(() => {
  forceStopPreventSleep()
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  process.env.PATH = realPath
  Object.defineProperty(process, 'platform', realPlatform)
  rmSync(dir, { recursive: true, force: true })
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
