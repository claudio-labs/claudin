// Pins envDynamic ahead of its move to platform/ (plan: arch slice
// ownership, A4): the Docker probe (memoized, Linux only), the bubblewrap
// flag, the musl fallback, and JetBrains terminal detection — the sync
// reader's generic 'pycharm' fallback, the async scan of ancestor processes
// for an IDE name (in JETBRAINS_IDES order), and the cache that scan fills.
//
// No host fact is read: exec and the ancestor walk are spied, process.platform
// and env.platform/env.terminal are set per test and restored. The JetBrains
// cache is module state with no reset, filled once per process, so the
// JetBrains describe runs in order and drives the one fill through the match
// path. That leaves the fill's other exits uncovered: macOS (null), a failed
// ancestor walk, and a walk with no IDE in it. A fresh module instance
// (cache-busting import) would reach them, but its coverage replaces the
// static instance's in the report. The feature('IS_LIBC_*') arms of
// isMuslEnvironment read false under bun test.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { stat } from 'fs/promises'
import { env } from 'src/shared/env.js'
import {
  envDynamic,
  getTerminalWithJetBrainsDetection,
  getTerminalWithJetBrainsDetectionAsync,
  initJetBrainsDetection,
} from 'src/platform/envDynamic.js'
import * as execFile from 'src/shared/proc/execFileNoThrow.js'
import * as processUtils from 'src/shared/proc/genericProcessUtils.js'

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const spies: Array<{ mockRestore: () => void }> = []
const savedEnvPlatform = env.platform
const savedEnvTerminal = env.terminal
let savedTerminalEmulator: string | undefined
let savedBubblewrap: string | undefined

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value })
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function fakeExec(code: number) {
  const spy = spyOn(execFile, 'execFileNoThrow').mockResolvedValue({ stdout: '', stderr: '', code })
  spies.push(spy)
  return spy
}

beforeAll(() => {
  savedTerminalEmulator = process.env.TERMINAL_EMULATOR
  savedBubblewrap = process.env.CLAUDIN_BUBBLEWRAP
})

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
  Object.defineProperty(process, 'platform', realPlatform)
  envDynamic.getIsDocker.cache.clear?.()
  env.platform = savedEnvPlatform
  env.terminal = savedEnvTerminal
  restoreEnv('TERMINAL_EMULATOR', savedTerminalEmulator)
  restoreEnv('CLAUDIN_BUBBLEWRAP', savedBubblewrap)
})

afterAll(() => {
  envDynamic.getIsDocker.cache.clear?.()
})

describe('envDynamic — the combined object', () => {
  test('carries every static env field plus the dynamic probes', () => {
    for (const key of Object.keys(env)) {
      if (key === 'terminal') continue
      expect(envDynamic).toHaveProperty(key)
    }
    expect(envDynamic.arch).toBe(process.arch)
    expect(envDynamic.getTerminalWithJetBrainsDetectionAsync).toBe(getTerminalWithJetBrainsDetectionAsync)
    expect(envDynamic.initJetBrainsDetection).toBe(initJetBrainsDetection)
    for (const fn of ['getIsDocker', 'getIsBubblewrapSandbox', 'isMuslEnvironment'] as const) {
      expect(typeof envDynamic[fn]).toBe('function')
    }
  })
})

describe('getIsDocker', () => {
  test('on Linux, true when `test -f /.dockerenv` exits 0', async () => {
    setPlatform('linux')
    const exec = fakeExec(0)
    expect(await envDynamic.getIsDocker()).toBe(true)
    expect(exec.mock.calls).toEqual([['test', ['-f', '/.dockerenv']]])
  })

  test('on Linux, false on any other exit code', async () => {
    setPlatform('linux')
    fakeExec(1)
    expect(await envDynamic.getIsDocker()).toBe(false)
  })

  test('memoized: the probe runs once per process', async () => {
    setPlatform('linux')
    const exec = fakeExec(0)
    await envDynamic.getIsDocker()
    await envDynamic.getIsDocker()
    expect(exec).toHaveBeenCalledTimes(1)
  })

  test('off Linux it is false without running anything', async () => {
    setPlatform('darwin')
    const exec = fakeExec(0)
    expect(await envDynamic.getIsDocker()).toBe(false)
    expect(exec).not.toHaveBeenCalled()
  })
})

describe('getIsBubblewrapSandbox', () => {
  test('true on Linux with CLAUDIN_BUBBLEWRAP truthy', () => {
    setPlatform('linux')
    process.env.CLAUDIN_BUBBLEWRAP = '1'
    expect(envDynamic.getIsBubblewrapSandbox()).toBe(true)
    process.env.CLAUDIN_BUBBLEWRAP = 'true'
    expect(envDynamic.getIsBubblewrapSandbox()).toBe(true)
  })

  test('false when the flag is unset or falsy', () => {
    setPlatform('linux')
    delete process.env.CLAUDIN_BUBBLEWRAP
    expect(envDynamic.getIsBubblewrapSandbox()).toBe(false)
    process.env.CLAUDIN_BUBBLEWRAP = '0'
    expect(envDynamic.getIsBubblewrapSandbox()).toBe(false)
  })

  test('false off Linux even with the flag', () => {
    setPlatform('darwin')
    process.env.CLAUDIN_BUBBLEWRAP = '1'
    expect(envDynamic.getIsBubblewrapSandbox()).toBe(false)
  })
})

describe('isMuslEnvironment', () => {
  test('off Linux it is false', () => {
    setPlatform('darwin')
    expect(envDynamic.isMuslEnvironment()).toBe(false)
  })

  test('on Linux it reports whether the musl loader the module probed at load exists', async () => {
    // The module stats this path at load, fire-and-forget; let that settle.
    const muslArch = process.arch === 'x64' ? 'x86_64' : 'aarch64'
    const present = await stat(`/lib/libc.musl-${muslArch}.so.1`).then(
      () => true,
      () => false,
    )
    await Bun.sleep(10)
    if (realPlatform.value !== 'linux') return
    expect(envDynamic.isMuslEnvironment()).toBe(present)
  })
})

// In order: the cache below is filled once per process, by the fourth test.
describe('JetBrains terminal detection', () => {
  function fakeAncestors(commands: string[]) {
    const spy = spyOn(processUtils, 'getAncestorCommandsAsync').mockResolvedValue(commands)
    spies.push(spy)
    return spy
  }

  test('outside a JetBrains terminal both readers return env.terminal, and init scans nothing', async () => {
    delete process.env.TERMINAL_EMULATOR
    env.platform = 'linux'
    env.terminal = 'test-term'
    const walk = fakeAncestors(['/opt/pycharm/bin/pycharm'])
    expect(getTerminalWithJetBrainsDetection()).toBe('test-term')
    expect(await getTerminalWithJetBrainsDetectionAsync()).toBe('test-term')
    await initJetBrainsDetection()
    expect(walk).not.toHaveBeenCalled()
  })

  test('on macOS a JediTerm terminal is left to env.terminal (bundle-id detection)', async () => {
    process.env.TERMINAL_EMULATOR = 'JetBrains-JediTerm'
    env.platform = 'darwin'
    env.terminal = 'mac-term'
    const walk = fakeAncestors(['/Applications/GoLand.app/goland'])
    expect(getTerminalWithJetBrainsDetection()).toBe('mac-term')
    expect(await getTerminalWithJetBrainsDetectionAsync()).toBe('mac-term')
    expect(walk).not.toHaveBeenCalled()
  })

  test('before any scan, the sync reader falls back to the generic "pycharm"', () => {
    process.env.TERMINAL_EMULATOR = 'JetBrains-JediTerm'
    env.platform = 'linux'
    env.terminal = 'test-term'
    expect(getTerminalWithJetBrainsDetection()).toBe('pycharm')
  })

  test('init walks ten ancestors and keeps the first IDE named, in JETBRAINS_IDES order', async () => {
    process.env.TERMINAL_EMULATOR = 'JetBrains-JediTerm'
    env.platform = 'linux'
    env.terminal = 'test-term'
    // 'jetbrains' and 'webstorm' are both in the second command; webstorm
    // comes first in the list, so it wins. Case is ignored.
    const walk = fakeAncestors(['/bin/zsh -l', '/opt/JetBrains/WebStorm/bin/WEBSTORM.sh', '/opt/goland/bin/goland'])
    await initJetBrainsDetection()
    expect(walk.mock.calls).toEqual([[process.pid, 10]])
    expect(getTerminalWithJetBrainsDetection()).toBe('webstorm')
  })

  test('after the scan, the async reader answers from the cache without walking again', async () => {
    process.env.TERMINAL_EMULATOR = 'JetBrains-JediTerm'
    env.platform = 'linux'
    const walk = fakeAncestors(['/opt/clion/bin/clion'])
    expect(await getTerminalWithJetBrainsDetectionAsync()).toBe('webstorm')
    await initJetBrainsDetection()
    expect(walk).not.toHaveBeenCalled()
  })

  test('the cached IDE is only used inside a JediTerm terminal', async () => {
    delete process.env.TERMINAL_EMULATOR
    env.terminal = 'plain-term'
    expect(getTerminalWithJetBrainsDetection()).toBe('plain-term')
    expect(await getTerminalWithJetBrainsDetectionAsync()).toBe('plain-term')
  })
})
