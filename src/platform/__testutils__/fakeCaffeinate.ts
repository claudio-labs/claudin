/**
 * A Mac whose `caffeinate` is a stand-in on the PATH: it logs how it was
 * started and stays alive, so the suites run on Linux too. The wait before the
 * hold is let go is cut to 200 ms.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { forceStopPreventSleep, RELEASE_DELAY_MS } from 'src/platform/preventSleep.js'

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const realPath = process.env.PATH
const realSetTimeout = globalThis.setTimeout
let dir: string

export function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
}

export function installFakeCaffeinate(): void {
  dir = mkdtempSync(join(tmpdir(), 'caffeinate-'))
  const fake = join(dir, 'caffeinate')
  writeFileSync(fake, `#!/bin/sh\necho "$$ $*" >> '${join(dir, 'log')}'\nexec sleep 30\n`)
  chmodSync(fake, 0o755)
  process.env.PATH = `${dir}${delimiter}${realPath}`
  setPlatform('darwin')
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    realSetTimeout(run, ms === RELEASE_DELAY_MS ? 200 : ms)) as typeof setTimeout
}

export function removeFakeCaffeinate(): void {
  forceStopPreventSleep()
  globalThis.setTimeout = realSetTimeout
  process.env.PATH = realPath
  Object.defineProperty(process, 'platform', realPlatform)
  rmSync(dir, { recursive: true, force: true })
}

/** One entry per launch: the pid, then the arguments. */
export function launches(): Array<{ pid: number; args: string }> {
  const log = join(dir, 'log')
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(line => ({ pid: Number(line.split(' ')[0]), args: line.slice(line.indexOf(' ') + 1) }))
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
