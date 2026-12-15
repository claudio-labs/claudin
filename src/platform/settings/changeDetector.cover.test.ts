/**
 * Cover for changeDetector.ts, the settings-file watcher that feeds settings
 * reloads. Written ahead of the commit that deletes the remote-mode flag
 * (getIsRemoteMode() has no setter, so it is always false), which drops the
 * `if (getIsRemoteMode()) return` at the top of initialize(). Nothing here
 * sets, mocks or asserts on it, and every test passes unchanged without it.
 *
 * What it pins: which directories are watched (only those already holding a
 * settings file, plus the managed drop-in dir; never flag settings) and what
 * the watch filter lets through; the chokidar options and the default
 * timings; how each settings path maps to its source and its ConfigChange
 * source name; that a change is reported only after the ConfigChange hooks,
 * and not at all when one blocks; that the process's own writes are swallowed
 * once, within five seconds; the deletion grace period (one timer per path,
 * cancelled by a re-add or a change, reported after it elapses); the MDM
 * poll (reports policySettings only when the snapshot moved, survives a failed
 * refresh); notifyChange/subscribe (the settings cache is reset before any
 * listener runs); and resetForTesting.
 *
 * Drives the real module over real temp dirs. chokidar is NOT mocked: a
 * passthrough spy on `chokidar.watch` reads the paths and options the module
 * hands it, and reaches the real FSWatcher it got back. Emitting on that
 * watcher calls the module's own handlers, so no test depends on fs timing,
 * except the two at the end that go through the filesystem. A passthrough spy
 * on `executeConfigChangeHooks` hands back each change's hook promise. The
 * module chains its report on that promise first, so awaiting it is enough to
 * see the report, or its absence. The timer spies are passthroughs too, used
 * only to read delays and to see what was cleared.
 *
 * `dispose()` is deliberately NOT called. It ends in `settingsChanged.clear()`,
 * which drops every subscriber, not only this file's. setupPluginHookHotReload
 * and the sandbox adapter subscribe once per process and never again, so one
 * call here would disarm them for the rest of the run (testing.md, "A reset
 * that clears a signal"). Its lines (and the `disposed` early returns that
 * only it can arm) stay uncovered. The module state is reset with
 * resetForTesting() instead, which closes the watcher, clears the poll and the
 * pending deletions, and keeps the subscribers. For the same reason
 * initialize()'s `registerCleanup(dispose)` is answered by a stub, so no
 * test leaves `dispose` in the process-wide shutdown registry.
 *
 * Process-global state touched and put back: `CLAUDIN_CONFIG_DIR` (user
 * settings), the original cwd (project and local settings), the managed
 * settings dir (its memoized path, pointed at a temp dir, so /etc is never
 * read), the flag settings path, the interactive flag (hooks need no trust
 * dialog in a non-interactive session, the `bun test` default), `CLAUDIN_SIMPLE`
 * (bare mode skips every hook), the MDM caches, the internal-write marks, the
 * settings cache, the hooks snapshot and the project-dir memo.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import chokidar, { type FSWatcher } from 'chokidar'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import {
  getFlagSettingsPath,
  getIsInteractive,
  getOriginalCwd,
  setFlagSettingsPath,
  setIsInteractive,
  setOriginalCwd,
} from 'src/platform/bootstrap/state.js'
import * as hooks from 'src/platform/lifecycleHooks/hooks.js'
import { resetHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { settingsChangeDetector } from 'src/platform/settings/changeDetector.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import { clearInternalWrites, markInternalWrite } from 'src/platform/settings/internalWrites.js'
import { getManagedFilePath, getManagedSettingsDropInDir } from 'src/platform/settings/managedPath.js'
import * as mdm from 'src/platform/settings/mdm/settings.js'
import {
  getCachedSettingsForSource,
  resetSettingsCache,
  setCachedSettingsForSource,
} from 'src/platform/settings/settingsCache.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import * as cleanupRegistry from 'src/shared/cleanupRegistry.js'

/** Fast write stability; deletions and the MDM poll are far enough off never to fire by themselves. */
const FAST = {
  stabilityThreshold: 40,
  pollInterval: 10,
  deletionGrace: 600_000,
  mdmPollInterval: 3_600_000,
}

type MdmResult = ReturnType<typeof mdm.getMdmSettings>
const emptyMdm = (): MdmResult => ({ settings: {}, errors: [] })

// ── process-global state, saved once ───────────────────────────────────────

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedSimple = process.env.CLAUDIN_SIMPLE
const savedOriginalCwd = getOriginalCwd()
const savedFlagPath = getFlagSettingsPath()
const savedInteractive = getIsInteractive()
let savedMdm: MdmResult
let savedHkcu: MdmResult
const managedMemo = getManagedFilePath.cache
const dropInMemo = getManagedSettingsDropInDir.cache
const savedManaged = { had: managedMemo.has(undefined), value: managedMemo.get(undefined) }
const savedDropIn = { had: dropInMemo.has(undefined), value: dropInMemo.get(undefined) }

beforeAll(() => {
  savedMdm = mdm.getMdmSettings()
  savedHkcu = mdm.getHkcuSettings()
})

afterAll(() => {
  mdm.setMdmSettingsCache(savedMdm, savedHkcu)
})

// ── per-test fixture ────────────────────────────────────────────────────────

let root = ''
let configDir = ''
let projectDir = ''
let managedDir = ''
let paths: {
  user: string
  project: string
  local: string
  policy: string
  dropIn: string
}

const realRegisterCleanup = cleanupRegistry.registerCleanup
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval

type Timer = { ms: number; args: unknown[]; handle: unknown; cleared: boolean }

let watchSpy: ReturnType<typeof spyOn<typeof chokidar, 'watch'>>
let hookSpy: ReturnType<typeof spyOn<typeof hooks, 'executeConfigChangeHooks'>>
let cleanups: unknown[] = []
let timeouts: Timer[] = []
let intervals: Timer[] = []
let reports: Array<{ source: SettingSource; cachedAtEmit: unknown }> = []
let unsubscribes: Array<() => void> = []
// What a test caches before a change. In a full run, a subscriber registered
// first by another module (the plugin-hook reload, say) can re-read the source
// before this suite's own one runs and cache null for it, so the reset is
// asserted as "the stale value is gone", not as "undefined".
const STALE = { cleanupPeriodDays: 7 }

function restoreMemo(memo: typeof managedMemo, saved: { had: boolean; value: unknown }): void {
  if (saved.had) memo.set(undefined, saved.value)
  else memo.delete(undefined)
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'settings-change-')))
  configDir = join(root, 'config')
  projectDir = join(root, 'project')
  managedDir = join(root, 'managed')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  paths = {
    user: join(configDir, 'settings.json'),
    project: join(projectDir, '.claudin', 'settings.json'),
    local: join(projectDir, '.claudin', 'settings.local.json'),
    policy: join(managedDir, 'managed-settings.json'),
    dropIn: join(managedDir, 'managed-settings.d'),
  }

  process.env.CLAUDIN_CONFIG_DIR = configDir
  delete process.env.CLAUDIN_SIMPLE
  setOriginalCwd(projectDir)
  setFlagSettingsPath(undefined)
  setIsInteractive(false)
  managedMemo.set(undefined, managedDir)
  dropInMemo.set(undefined, paths.dropIn)
  mdm.setMdmSettingsCache(emptyMdm(), emptyMdm())
  clearInternalWrites()
  resetSettingsCache()
  resetHooksConfigSnapshot()
  await settingsChangeDetector.resetForTesting(FAST)

  cleanups = []
  timeouts = []
  intervals = []
  reports = []
  watchSpy = spyOn(chokidar, 'watch')
  hookSpy = spyOn(hooks, 'executeConfigChangeHooks')
  spyOn(cleanupRegistry, 'registerCleanup').mockImplementation(fn => {
    if (fn !== settingsChangeDetector.dispose) return realRegisterCleanup(fn)
    cleanups.push(fn)
    return () => {}
  })
  spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...args)
    timeouts.push({ ms: ms ?? 0, args, handle, cleared: false })
    return handle
  }) as typeof setTimeout)
  spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
    for (const t of timeouts) if (t.handle === handle) t.cleared = true
    realClearTimeout(handle)
  }) as typeof clearTimeout)
  spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetInterval(fn, ms, ...args)
    intervals.push({ ms: ms ?? 0, args, handle, cleared: false })
    return handle
  }) as typeof setInterval)
  spyOn(globalThis, 'clearInterval').mockImplementation(((handle?: ReturnType<typeof setInterval>) => {
    for (const t of intervals) if (t.handle === handle) t.cleared = true
    realClearInterval(handle)
  }) as typeof clearInterval)

  unsubscribes = [
    settingsChangeDetector.subscribe(source => {
      reports.push({ source, cachedAtEmit: getCachedSettingsForSource(source) })
    }),
  ]
})

afterEach(async () => {
  for (const off of unsubscribes) off()
  unsubscribes = []
  // Closes the watcher and clears the poll and every pending deletion, through
  // the real clear functions, before the spies are handed back.
  await settingsChangeDetector.resetForTesting()
  mock.restore()
  setSystemTime()
  clearInternalWrites()
  // Restore before removing the dirs the state points at.
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
  setOriginalCwd(savedOriginalCwd)
  setFlagSettingsPath(savedFlagPath)
  setIsInteractive(savedInteractive)
  restoreMemo(managedMemo, savedManaged)
  restoreMemo(dropInMemo, savedDropIn)
  resetSettingsCache()
  resetHooksConfigSnapshot()
  // Memoized by cwd only: a hook input built while the config dir pointed
  // here would pin it for every later file in the run.
  getProjectDir.cache.clear?.()
  rmSync(root, { recursive: true, force: true })
})

// ── helpers ─────────────────────────────────────────────────────────────────

function put(path: string, content = '{}'): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
  return path
}

type WatchOptions = NonNullable<Parameters<typeof chokidar.watch>[1]>
type Ignored = (path: string, stats?: { isFile(): boolean; isDirectory(): boolean }) => boolean

function watchCall(): { paths: string[]; options: WatchOptions; watcher: FSWatcher } {
  expect(watchSpy).toHaveBeenCalledTimes(1)
  const [dirs, options] = watchSpy.mock.calls[0]!
  return { paths: dirs as string[], options: options!, watcher: watchSpy.mock.results[0]!.value as FSWatcher }
}

async function watching(): Promise<FSWatcher> {
  await settingsChangeDetector.initialize()
  return watchCall().watcher
}

/**
 * Wait until every change handed to the hooks so far has been decided. The
 * module attaches its report to each hook promise before this awaits it, so
 * by the time this resolves the report has happened, or never will.
 */
async function settled(): Promise<void> {
  await Promise.allSettled(hookSpy.mock.results.map(r => r.value as Promise<unknown>))
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

const reported = (): SettingSource[] => reports.map(r => r.source)
const deletionTimers = (): Timer[] => timeouts.filter(t => t.args.length === 2 && typeof t.args[0] === 'string')

/** User settings carrying one ConfigChange hook. Written before initialize(), so the real watcher never sees it. */
function writeUserHook(matcher: string, command: string): void {
  put(
    paths.user,
    JSON.stringify({ hooks: { ConfigChange: [{ matcher, hooks: [{ type: 'command', command }] }] } }),
  )
  resetSettingsCache()
  resetHooksConfigSnapshot()
}

// ── what it watches ─────────────────────────────────────────────────────────

describe('watched directories', () => {
  test('only the directories that already hold a settings file, in source order', async () => {
    put(paths.user)
    put(paths.local)

    await settingsChangeDetector.initialize()

    expect(watchCall().paths).toEqual([configDir, join(projectDir, '.claudin')])
  })

  test('with no settings file anywhere there is no watcher', async () => {
    mkdirSync(join(projectDir, '.claudin'))
    put(join(configDir, 'keybindings.json'))

    await settingsChangeDetector.initialize()

    expect(watchSpy).not.toHaveBeenCalled()
  })

  test('a settings path that is a directory does not count', async () => {
    mkdirSync(paths.user)

    await settingsChangeDetector.initialize()

    expect(watchSpy).not.toHaveBeenCalled()
  })

  test('the managed drop-in directory is watched after the settings dirs', async () => {
    put(paths.policy)
    mkdirSync(paths.dropIn)

    await settingsChangeDetector.initialize()

    expect(watchCall().paths).toEqual([managedDir, paths.dropIn])
  })

  test('the drop-in directory alone is enough to start a watcher', async () => {
    mkdirSync(paths.dropIn, { recursive: true })

    await settingsChangeDetector.initialize()

    expect(watchCall().paths).toEqual([paths.dropIn])
  })

  test('flag settings are never watched', async () => {
    const flagFile = put(join(root, 'flags', 'settings.json'))
    setFlagSettingsPath(flagFile)

    await settingsChangeDetector.initialize()

    expect(watchSpy).not.toHaveBeenCalled()
  })
})

describe('the watch filter', () => {
  const file = { isFile: () => true, isDirectory: () => false }
  const dir = { isFile: () => false, isDirectory: () => true }
  const socket = { isFile: () => false, isDirectory: () => false }

  async function filter(): Promise<Ignored> {
    put(paths.user)
    put(paths.project)
    mkdirSync(paths.dropIn, { recursive: true })
    await settingsChangeDetector.initialize()
    return watchCall().options.ignored as Ignored
  }

  test('lets every potential settings file of a watched dir through, even one not created yet', async () => {
    const ignored = await filter()

    expect(ignored(paths.user, file)).toBe(false)
    expect(ignored(paths.project, file)).toBe(false)
    expect(ignored(paths.local, file)).toBe(false)
    // Normalized before the comparison.
    expect(ignored([configDir, '.', 'settings.json'].join(sep), file)).toBe(false)
  })

  test('drops every other file in a watched dir', async () => {
    const ignored = await filter()

    expect(ignored(join(configDir, 'keybindings.json'), file)).toBe(true)
    expect(ignored(join(projectDir, '.claudin', 'other.json'), file)).toBe(true)
    // The policy file's dir is not watched here: no file of it existed.
    expect(ignored(paths.policy, file)).toBe(true)
  })

  test('lets directories and not-yet-stat\u2019ed paths through', async () => {
    const ignored = await filter()

    expect(ignored(join(configDir, 'sub'), dir)).toBe(false)
    expect(ignored(join(configDir, 'anything.txt'))).toBe(false)
  })

  test('drops special files and anything under .git', async () => {
    const ignored = await filter()

    expect(ignored(paths.user, socket)).toBe(true)
    expect(ignored(join(projectDir, '.git', 'config'))).toBe(true)
    expect(ignored(join(projectDir, '.git'), dir)).toBe(true)
    expect(ignored(join(projectDir, '.gitignore'), file)).toBe(true)
  })

  test('lets .json files inside the drop-in directory through, and nothing else there', async () => {
    const ignored = await filter()

    expect(ignored(join(paths.dropIn, '10-team.json'), file)).toBe(false)
    expect(ignored(join(paths.dropIn, 'README.md'), file)).toBe(true)
    expect(ignored(join(`${paths.dropIn}-old`, '10-team.json'), file)).toBe(true)
  })
})

describe('watcher options', () => {
  test('passes the timing overrides and the fixed options to chokidar', async () => {
    put(paths.user)

    await settingsChangeDetector.initialize()

    expect(watchCall().options).toMatchObject({
      persistent: false,
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: { stabilityThreshold: 40, pollInterval: 10 },
      ignorePermissionErrors: true,
      usePolling: false,
      atomic: true,
    })
  })

  test('without overrides: 1000/500 ms write stability, a 30 min MDM poll, a 1.7 s deletion grace', async () => {
    await settingsChangeDetector.resetForTesting()
    put(paths.user)

    const watcher = await watching()
    watcher.emit('unlink', paths.user)

    expect(watchCall().options.awaitWriteFinish).toEqual({ stabilityThreshold: 1000, pollInterval: 500 })
    expect(intervals.map(t => t.ms)).toContain(30 * 60 * 1000)
    expect(deletionTimers().map(t => t.ms)).toEqual([1700])
  })

  test('listens to change, unlink and add', async () => {
    put(paths.user)

    const watcher = await watching()

    expect(watcher.listenerCount('change')).toBe(1)
    expect(watcher.listenerCount('unlink')).toBe(1)
    expect(watcher.listenerCount('add')).toBe(1)
  })
})

describe('initialize', () => {
  test('is a no-op the second time', async () => {
    put(paths.user)

    await settingsChangeDetector.initialize()
    await settingsChangeDetector.initialize()

    expect(watchSpy).toHaveBeenCalledTimes(1)
    expect(intervals.filter(t => t.ms === FAST.mdmPollInterval)).toHaveLength(1)
  })

  test('registers dispose for shutdown and starts the MDM poll even with nothing to watch', async () => {
    await settingsChangeDetector.initialize()

    expect(watchSpy).not.toHaveBeenCalled()
    expect(cleanups).toEqual([settingsChangeDetector.dispose])
    expect(intervals.filter(t => t.ms === FAST.mdmPollInterval)).toHaveLength(1)
  })
})

// ── reporting a change ──────────────────────────────────────────────────────

describe('a change to a settings file', () => {
  test('is reported with its source, after the settings cache is reset', async () => {
    put(paths.user)
    const watcher = await watching()
    setCachedSettingsForSource('userSettings', STALE)

    watcher.emit('change', paths.user)
    await settled()

    expect(reports.map(r => r.source)).toEqual(['userSettings'])
    expect(reports[0]!.cachedAtEmit).not.toEqual(STALE)
  })

  test('each settings file reports its own source', async () => {
    put(paths.user)
    put(paths.project)
    put(paths.policy)
    mkdirSync(paths.dropIn)
    const watcher = await watching()

    for (const path of [paths.user, paths.project, paths.local, paths.policy, join(paths.dropIn, '20-x.json')]) {
      watcher.emit('change', path)
      await settled()
    }

    expect(reported()).toEqual(['userSettings', 'projectSettings', 'localSettings', 'policySettings', 'policySettings'])
  })

  test('an event for a path that is not a settings file is ignored', async () => {
    put(paths.user)
    const watcher = await watching()
    const other = join(configDir, 'keybindings.json')

    watcher.emit('change', other)
    watcher.emit('add', other)
    watcher.emit('unlink', other)

    expect(hookSpy).not.toHaveBeenCalled()
    expect(deletionTimers()).toEqual([])
    expect(reports).toEqual([])
  })

  test('a write the process made itself is swallowed, once', async () => {
    put(paths.user)
    const watcher = await watching()

    markInternalWrite(paths.user)
    watcher.emit('change', paths.user)
    expect(hookSpy).not.toHaveBeenCalled()

    watcher.emit('change', paths.user)
    await settled()
    expect(reported()).toEqual(['userSettings'])
  })

  test('an internal-write mark counts for five seconds', async () => {
    put(paths.user)
    put(paths.project)
    const watcher = await watching()
    const now = Date.now()

    setSystemTime(now - 4_000)
    markInternalWrite(paths.user)
    setSystemTime(now - 6_000)
    markInternalWrite(paths.project)
    setSystemTime()

    watcher.emit('change', paths.user)
    watcher.emit('change', paths.project)
    await settled()

    expect(reported()).toEqual(['projectSettings'])
  })
})

describe('ConfigChange hooks', () => {
  test('run with the source name and the path of each change', async () => {
    const out = join(root, 'hook-input.jsonl')
    writeUserHook('*', `cat >> '${out}'; echo >> '${out}'`)
    put(paths.project)
    mkdirSync(paths.dropIn, { recursive: true })
    const watcher = await watching()
    const dropInFile = join(paths.dropIn, '10-x.json')

    for (const path of [paths.user, paths.project, paths.local, dropInFile]) {
      watcher.emit('change', path)
      await settled()
    }

    const inputs = readFileSync(out, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { hook_event_name: string; source: string; file_path: string })
    expect(inputs.map(i => [i.hook_event_name, i.source, i.file_path])).toEqual([
      ['ConfigChange', 'user_settings', paths.user],
      ['ConfigChange', 'project_settings', paths.project],
      ['ConfigChange', 'local_settings', paths.local],
      ['ConfigChange', 'policy_settings', dropInFile],
    ])
    expect(reported()).toEqual(['userSettings', 'projectSettings', 'localSettings', 'policySettings'])
  })

  test('a blocking hook (exit 2) keeps the change from being applied', async () => {
    writeUserHook('user_settings', 'cat > /dev/null; exit 2')
    put(paths.project)
    const watcher = await watching()
    setCachedSettingsForSource('userSettings', { cleanupPeriodDays: 7 })

    watcher.emit('change', paths.user)
    await settled()
    expect(reports).toEqual([])
    // Not even the cache was reset.
    expect(getCachedSettingsForSource('userSettings')).toEqual({ cleanupPeriodDays: 7 })

    // The hook only matches user settings: a project change goes through.
    watcher.emit('change', paths.project)
    await settled()
    expect(reported()).toEqual(['projectSettings'])
  })

  test('a blocking hook keeps a deletion from being applied', async () => {
    await settingsChangeDetector.resetForTesting({ ...FAST, deletionGrace: 20 })
    writeUserHook('user_settings', 'cat > /dev/null; exit 2')
    const watcher = await watching()

    watcher.emit('unlink', paths.user)
    await waitFor(() => hookSpy.mock.calls.length === 1, 'the deletion to reach the hooks')
    await settled()

    expect(hookSpy.mock.calls[0]!.slice(0, 2)).toEqual(['user_settings', paths.user])
    expect(reports).toEqual([])
  })
})

// ── deletions ───────────────────────────────────────────────────────────────

describe('a deleted settings file', () => {
  test('is reported only after the grace period, through the hooks', async () => {
    await settingsChangeDetector.resetForTesting({ ...FAST, deletionGrace: 20 })
    put(paths.user)
    const watcher = await watching()

    watcher.emit('unlink', paths.user)
    expect(hookSpy).not.toHaveBeenCalled()
    expect(deletionTimers().map(t => [t.ms, ...t.args])).toEqual([[20, paths.user, 'userSettings']])

    await waitFor(() => hookSpy.mock.calls.length === 1, 'the grace period to end')
    await settled()

    expect(hookSpy.mock.calls[0]!.slice(0, 2)).toEqual(['user_settings', paths.user])
    expect(reported()).toEqual(['userSettings'])
  })

  test('a second unlink while one is pending arms no second timer', async () => {
    put(paths.user)
    const watcher = await watching()

    watcher.emit('unlink', paths.user)
    watcher.emit('unlink', paths.user)

    expect(deletionTimers()).toHaveLength(1)
    expect(deletionTimers()[0]!.cleared).toBe(false)
  })

  for (const event of ['add', 'change'] as const) {
    test(`recreated within the grace period (${event}): the deletion is dropped and one change is reported`, async () => {
      put(paths.user)
      const watcher = await watching()

      watcher.emit('unlink', paths.user)
      watcher.emit(event, paths.user)
      await settled()

      expect(deletionTimers()).toHaveLength(1)
      expect(deletionTimers()[0]!.cleared).toBe(true)
      expect(hookSpy).toHaveBeenCalledTimes(1)
      expect(reported()).toEqual(['userSettings'])

      // The path is free again: a later deletion arms a fresh timer.
      watcher.emit('unlink', paths.user)
      expect(deletionTimers()).toHaveLength(2)
    })
  }
})

// ── notify / subscribe ──────────────────────────────────────────────────────

describe('notifyChange and subscribe', () => {
  test('notifyChange resets the cache, then tells every subscriber at once', () => {
    const second: SettingSource[] = []
    unsubscribes.push(settingsChangeDetector.subscribe(source => second.push(source)))
    setCachedSettingsForSource('policySettings', STALE)

    settingsChangeDetector.notifyChange('policySettings')

    expect(reports.map(r => r.source)).toEqual(['policySettings'])
    expect(reports[0]!.cachedAtEmit).not.toEqual(STALE)
    expect(second).toEqual(['policySettings'])
  })

  test('an unsubscribed listener hears nothing more', () => {
    const heard: SettingSource[] = []
    const off = settingsChangeDetector.subscribe(source => heard.push(source))

    settingsChangeDetector.notifyChange('userSettings')
    off()
    settingsChangeDetector.notifyChange('localSettings')

    expect(heard).toEqual(['userSettings'])
    expect(reported()).toEqual(['userSettings', 'localSettings'])
  })
})

// ── the MDM poll ────────────────────────────────────────────────────────────

describe('the MDM poll', () => {
  const MDM = (): MdmResult => ({ settings: { cleanupPeriodDays: 7 }, errors: [] })

  async function polling(): Promise<ReturnType<typeof spyOn<typeof mdm, 'refreshMdmSettings'>>> {
    await settingsChangeDetector.resetForTesting({ ...FAST, mdmPollInterval: 15 })
    return spyOn(mdm, 'refreshMdmSettings')
  }

  async function ticks(spy: { mock: { results: Array<{ value: unknown }> } }, n: number): Promise<void> {
    await waitFor(() => spy.mock.results.length >= n, `${n} MDM polls`)
    await Promise.allSettled(spy.mock.results.map(r => r.value as Promise<unknown>))
  }

  test('a poll that finds the MDM settings changed updates the cache and reports policySettings, once', async () => {
    const refresh = await polling()
    mdm.setMdmSettingsCache(MDM(), emptyMdm())

    await settingsChangeDetector.initialize()
    await waitFor(() => reports.length > 0, 'the poll to report')
    await ticks(refresh, refresh.mock.results.length + 2)

    // The refreshed read (nothing on this machine) replaced the cached one.
    expect(mdm.getMdmSettings().settings).toEqual({})
    expect(reported()).toEqual(['policySettings'])
  })

  test('a change to the HKCU half counts too', async () => {
    const refresh = await polling()
    mdm.setMdmSettingsCache(emptyMdm(), MDM())

    await settingsChangeDetector.initialize()
    await waitFor(() => reports.length > 0, 'the poll to report')
    await ticks(refresh, refresh.mock.results.length + 1)

    expect(mdm.getHkcuSettings().settings).toEqual({})
    expect(reported()).toEqual(['policySettings'])
  })

  test('a poll that finds nothing changed reports nothing', async () => {
    const refresh = await polling()

    await settingsChangeDetector.initialize()
    await ticks(refresh, 3)

    expect(reports).toEqual([])
  })

  test('a failed refresh does not stop the poll', async () => {
    const refresh = await polling()
    let calls = 0
    refresh.mockImplementation(async () => {
      calls += 1
      if (calls === 1) throw new Error('plutil exploded')
      return { mdm: MDM(), hkcu: emptyMdm() }
    })

    await settingsChangeDetector.initialize()
    await waitFor(() => reports.length > 0, 'the poll after the failure to report')

    expect(calls).toBeGreaterThanOrEqual(2)
    expect(mdm.getMdmSettings().settings).toEqual({ cleanupPeriodDays: 7 })
    expect(reported()).toEqual(['policySettings'])
  })
})

// ── resetForTesting ─────────────────────────────────────────────────────────

describe('resetForTesting', () => {
  test('closes the watcher, stops the poll and drops a pending deletion, but keeps the subscribers', async () => {
    put(paths.user)
    const watcher = await watching()
    watcher.emit('unlink', paths.user)
    const poll = intervals.find(t => t.ms === FAST.mdmPollInterval)!

    await settingsChangeDetector.resetForTesting(FAST)

    expect(watcher.closed).toBe(true)
    expect(poll.cleared).toBe(true)
    expect(deletionTimers()[0]!.cleared).toBe(true)
    settingsChangeDetector.notifyChange('userSettings')
    expect(reported()).toEqual(['userSettings'])
    // And it can start again.
    await settingsChangeDetector.initialize()
    expect(watchSpy).toHaveBeenCalledTimes(2)
  })
})

// ── through the filesystem ──────────────────────────────────────────────────

describe('end to end', () => {
  test('a real write to a watched settings file is reported', async () => {
    put(paths.user)
    const watcher = await watching()
    await new Promise<void>(resolve => watcher.once('ready', () => resolve()))

    writeFileSync(paths.user, JSON.stringify({ cleanupPeriodDays: 9 }))

    await waitFor(() => reports.length > 0, 'the write to be reported', 8000)
    await settled()
    expect(reported()).toEqual(['userSettings'])
  }, 15000)

  test('a settings file created after start, beside a watched one, is reported', async () => {
    put(paths.project)
    const watcher = await watching()
    await new Promise<void>(resolve => watcher.once('ready', () => resolve()))

    writeFileSync(paths.local, '{}')

    await waitFor(() => reports.length > 0, 'the new file to be reported', 8000)
    await settled()
    expect(reported()).toEqual(['localSettings'])
  }, 15000)
})
