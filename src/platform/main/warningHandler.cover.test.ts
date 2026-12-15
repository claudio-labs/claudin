// Pins initializeWarningHandler ahead of its move to platform/main/ (plan:
// arch slice ownership, A4): the process 'warning' policy. Outside a
// development run every existing 'warning' listener is removed (so Node's
// default stderr printer goes) and one handler is installed, once; a
// development run (NODE_ENV=development, or argv[1]/execPath under a build
// directory, Windows paths normalized) keeps the others. The handler only
// speaks under CLAUDIN_DEBUG, tagging the known AbortSignal/EventTarget
// MaxListeners warnings as internal, and never throws.
//
// Process state: argv[1], execPath, NODE_ENV and CLAUDIN_DEBUG are set per
// test and restored; every 'warning' listener is put back exactly as it was.
// The handler is called directly rather than through process.emitWarning, so
// no other listener in the run sees these warnings. Not observable: the
// per-key counts and their MAX_WARNING_KEYS bound, which nothing reads.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as debug from 'src/shared/debug.js'
import * as platform from 'src/shared/proc/platform.js'
import { initializeWarningHandler, MAX_WARNING_KEYS } from 'src/platform/main/warningHandler.js'

type WarningListener = (warning: Error) => void

const realExecPath = Object.getOwnPropertyDescriptor(process, 'execPath')!
let savedArgv1: string | undefined
let savedNodeEnv: string | undefined
let savedDebug: string | undefined
let savedListeners: WarningListener[] = []
const spies: Array<{ mockRestore: () => void }> = []
const sentinel: WarningListener = () => {}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function setExecPath(value: string): void {
  Object.defineProperty(process, 'execPath', { ...realExecPath, value })
}

/** A non-development launch: a plain install path, NODE_ENV test, Linux. */
function asInstalledRun(): void {
  process.argv[1] = '/usr/lib/node_modules/claudin/dist/cli.mjs'
  setExecPath('/usr/bin/node')
  process.env.NODE_ENV = 'test'
}

function warningListeners(): WarningListener[] {
  return process.listeners('warning') as WarningListener[]
}

/** Runs init and returns the handler it installed (the one new listener). */
function installAndGetHandler(): WarningListener {
  const before = new Set(warningListeners())
  initializeWarningHandler()
  const added = warningListeners().filter(l => !before.has(l))
  expect(added).toHaveLength(1)
  return added[0]!
}

beforeEach(() => {
  savedArgv1 = process.argv[1]
  savedNodeEnv = process.env.NODE_ENV
  savedDebug = process.env.CLAUDIN_DEBUG
  savedListeners = warningListeners()
  // Every test starts from no listeners, so a handler an earlier file left
  // installed cannot turn the first init into a no-op.
  process.removeAllListeners('warning')
  delete process.env.CLAUDIN_DEBUG
  spies.push(spyOn(platform, 'getPlatform').mockReturnValue('linux'))
})

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
  process.removeAllListeners('warning')
  for (const l of savedListeners) process.on('warning', l)
  if (savedArgv1 === undefined) process.argv.splice(1, 1)
  else process.argv[1] = savedArgv1
  Object.defineProperty(process, 'execPath', realExecPath)
  restoreEnv('NODE_ENV', savedNodeEnv)
  restoreEnv('CLAUDIN_DEBUG', savedDebug)
})

describe('initializeWarningHandler — which listeners survive', () => {
  test('an installed run removes every other warning listener and adds exactly one', () => {
    asInstalledRun()
    process.on('warning', sentinel)
    initializeWarningHandler()
    const after = warningListeners()
    expect(after).toHaveLength(1)
    expect(after).not.toContain(sentinel)
  })

  test('a second call is a no-op while the handler is installed', () => {
    asInstalledRun()
    const handler = installAndGetHandler()
    process.on('warning', sentinel)
    initializeWarningHandler()
    expect(warningListeners()).toEqual([handler, sentinel])
  })

  test('once removed, the next call installs a handler again', () => {
    asInstalledRun()
    const first = installAndGetHandler()
    process.removeListener('warning', first)
    initializeWarningHandler()
    expect(warningListeners()).toHaveLength(1)
    expect(warningListeners()[0]).not.toBe(first)
  })

  test('NODE_ENV=development keeps the other listeners', () => {
    asInstalledRun()
    process.env.NODE_ENV = 'development'
    process.on('warning', sentinel)
    initializeWarningHandler()
    const after = warningListeners()
    expect(after[0]).toBe(sentinel)
    expect(after).toHaveLength(2)
  })

  test.each([
    ['argv[1]', '/home/dev/claudin/build-ant/cli.js'],
    ['argv[1]', '/home/dev/claudin/build-external/cli.js'],
    ['argv[1]', '/home/dev/claudin/build-external-native/cli'],
    ['execPath', '/opt/build-ant-native/claude'],
    ['execPath', '/opt/build-external/node'],
  ])('a build directory in %s (%s) counts as development', (where, path) => {
    asInstalledRun()
    if (where === 'argv[1]') process.argv[1] = path
    else setExecPath(path)
    process.on('warning', sentinel)
    initializeWarningHandler()
    expect(warningListeners()).toContain(sentinel)
  })

  test('a build-ish name without the surrounding slashes does not', () => {
    asInstalledRun()
    process.argv[1] = '/home/dev/my-build-ant-thing/cli.js'
    setExecPath('/opt/build-ant')
    process.on('warning', sentinel)
    initializeWarningHandler()
    expect(warningListeners()).not.toContain(sentinel)
  })

  test('an empty argv[1] falls back to the execPath check alone', () => {
    asInstalledRun()
    process.argv[1] = ''
    setExecPath('C:/tools/build-external/node.exe')
    process.on('warning', sentinel)
    initializeWarningHandler()
    expect(warningListeners()).toContain(sentinel)
  })

  test('on Windows, backslash paths are normalized before the build-dir check', () => {
    asInstalledRun()
    spies.splice(0).forEach(s => s.mockRestore())
    spies.push(spyOn(platform, 'getPlatform').mockReturnValue('windows'))
    process.argv[1] = 'C:\\dev\\claudin\\build-external\\cli.js'
    setExecPath('C:\\Program Files\\nodejs\\node.exe')
    process.on('warning', sentinel)
    initializeWarningHandler()
    expect(warningListeners()).toContain(sentinel)
  })

  test('off Windows the same backslash path is not a build directory', () => {
    asInstalledRun()
    process.argv[1] = 'C:\\dev\\claudin\\build-external\\cli.js'
    process.on('warning', sentinel)
    initializeWarningHandler()
    expect(warningListeners()).not.toContain(sentinel)
  })
})

describe('the installed handler', () => {
  function debugSpy() {
    const spy = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
    spies.push(spy)
    return spy
  }

  function makeWarning(name: string, message: string): Error {
    const w = new Error(message)
    w.name = name
    return w
  }

  test('is silent unless CLAUDIN_DEBUG is set', () => {
    asInstalledRun()
    const log = debugSpy()
    const handler = installAndGetHandler()
    handler(makeWarning('DeprecationWarning', 'Buffer() is deprecated'))
    expect(log).not.toHaveBeenCalled()
  })

  test('under CLAUDIN_DEBUG, a warning is logged at warn level with a [Warning] prefix', () => {
    asInstalledRun()
    process.env.CLAUDIN_DEBUG = '1'
    const log = debugSpy()
    const handler = installAndGetHandler()
    handler(makeWarning('DeprecationWarning', 'Buffer() is deprecated'))
    expect(log.mock.calls).toEqual([['[Warning] DeprecationWarning: Buffer() is deprecated', { level: 'warn' }]])
  })

  test('the AbortSignal and EventTarget MaxListeners warnings are tagged internal', () => {
    asInstalledRun()
    process.env.CLAUDIN_DEBUG = 'true'
    const log = debugSpy()
    const handler = installAndGetHandler()
    // Node's real AbortSignal text names EventTarget too, so it matches both
    // patterns; the first two lines below match exactly one each.
    handler(makeWarning('MaxListenersExceededWarning', '11 abort listeners added to [AbortSignal]'))
    handler(makeWarning('MaxListenersExceededWarning', '11 listeners added to [EventTarget]'))
    handler(makeWarning('MaxListenersExceededWarning', 'Possible EventTarget memory leak detected. 11 abort listeners added to [AbortSignal]'))
    handler(makeWarning('MaxListenersExceededWarning', 'Possible EventEmitter memory leak detected. 11 exit listeners added to [process]'))
    handler(makeWarning('Warning', 'AbortSignal and EventTarget, but not a MaxListeners warning'))
    expect(log.mock.calls.map(c => c[0])).toEqual([
      '[Internal Warning] MaxListenersExceededWarning: 11 abort listeners added to [AbortSignal]',
      '[Internal Warning] MaxListenersExceededWarning: 11 listeners added to [EventTarget]',
      '[Internal Warning] MaxListenersExceededWarning: Possible EventTarget memory leak detected. 11 abort listeners added to [AbortSignal]',
      '[Warning] MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 exit listeners added to [process]',
      '[Warning] Warning: AbortSignal and EventTarget, but not a MaxListeners warning',
    ])
  })

  test('a falsy CLAUDIN_DEBUG keeps it silent', () => {
    asInstalledRun()
    process.env.CLAUDIN_DEBUG = '0'
    const log = debugSpy()
    installAndGetHandler()(makeWarning('Warning', 'x'))
    expect(log).not.toHaveBeenCalled()
  })

  test('never throws, even on a malformed warning or a failing logger', () => {
    asInstalledRun()
    process.env.CLAUDIN_DEBUG = '1'
    spies.push(
      spyOn(debug, 'logForDebugging').mockImplementation(() => {
        throw new Error('logger down')
      }),
    )
    const handler = installAndGetHandler()
    expect(() => handler({ name: 'Broken' } as Error)).not.toThrow()
    expect(() => handler(makeWarning('Warning', 'fine'))).not.toThrow()
  })

  test('the key map is bounded at 1000 entries', () => {
    expect(MAX_WARNING_KEYS).toBe(1000)
  })
})
