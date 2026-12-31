/**
 * Characterization of the skill/command directory watcher as it stands.
 *
 * Drives the real module over real temp dirs. chokidar is NOT mocked: the
 * suite spies on `chokidar.watch` (passthrough, restored after each test) to
 * read the exact path list and options the module hands it, and to reach the
 * real FSWatcher it got back — emitting on that watcher calls the module's
 * own `handleChange`, which keeps the debounce tests free of fs timing. One
 * test goes through the filesystem end to end.
 *
 * Process-global state touched and put back: the process cwd (project dirs
 * resolve against `process.cwd()`), `CLAUDIN_CONFIG_DIR` (user dirs and the
 * user settings.json that carries the ConfigChange hooks), `CLAUDIN_SIMPLE`
 * (bare mode skips every hook), the `--add-dir` list, the settings cache, the
 * hooks snapshot and the dynamic-skill state. The module's debounce timer is
 * cleared by `dispose()` + `resetForTesting()` after every test.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import chokidar, { type FSWatcher } from 'chokidar'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import {
  _getSkillLatchSnapshotForTests,
  _seedSentSkillNamesForTests,
  resetSentSkillNames,
} from 'src/agent/attachments/skill-bash-gates.js'
import {
  getAdditionalDirectoriesForClaudeMd,
  setAdditionalDirectoriesForClaudeMd,
} from 'src/platform/bootstrap/state.js'
import { resetHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import { addSkillDirectories, clearDynamicSkills } from 'src/skills/loadSkillsDir.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
import { makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'

const FAST = {
  stabilityThreshold: 40,
  pollInterval: 10,
  reloadDebounce: 25,
  chokidarInterval: 20,
}

let root = ''
let configDir = ''
let projectDir = ''
let savedCwd = ''
let savedConfigDir: string | undefined
let savedSimple: string | undefined
let savedAddDirs: string[] = []
let watchSpy: ReturnType<typeof spyOn<typeof chokidar, 'watch'>>
let unsubscribes: Array<() => void> = []

beforeAll(() => {
  savedCwd = process.cwd()
  savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
  savedSimple = process.env.CLAUDIN_SIMPLE
  savedAddDirs = [...getAdditionalDirectoriesForClaudeMd()]
})

afterAll(() => {
  process.chdir(savedCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
  setAdditionalDirectoriesForClaudeMd(savedAddDirs)
  resetSettingsCache()
  resetHooksConfigSnapshot()
})

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'skill-change-')))
  configDir = join(root, 'config')
  projectDir = join(root, 'project')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  process.chdir(projectDir)
  process.env.CLAUDIN_CONFIG_DIR = configDir
  delete process.env.CLAUDIN_SIMPLE
  setAdditionalDirectoriesForClaudeMd([])
  resetSettingsCache()
  resetHooksConfigSnapshot()
  await skillChangeDetector.resetForTesting(FAST)
  watchSpy = spyOn(chokidar, 'watch')
})

afterEach(async () => {
  for (const off of unsubscribes) off()
  unsubscribes = []
  await skillChangeDetector.dispose()
  await skillChangeDetector.resetForTesting()
  watchSpy.mockRestore()
  clearDynamicSkills()
  // Restore before removing the dirs the state points at.
  process.chdir(savedCwd)
  setAdditionalDirectoriesForClaudeMd([])
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  resetSettingsCache()
  resetHooksConfigSnapshot()
  // Memoized by cwd only: a hook that read the transcript path while the
  // config dir pointed here would pin it for every later file in the run.
  getProjectDir.cache.clear?.()
  rmSync(root, { recursive: true, force: true })
})

function mk(...parts: string[]): string {
  const dir = join(...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

type WatchOptions = NonNullable<Parameters<typeof chokidar.watch>[1]>

function watchCall(): { paths: string[]; options: WatchOptions; watcher: FSWatcher } {
  expect(watchSpy).toHaveBeenCalledTimes(1)
  const [paths, options] = watchSpy.mock.calls[0]!
  const watcher = watchSpy.mock.results[0]!.value as FSWatcher
  return { paths: paths as string[], options: options!, watcher }
}

function countEmits(): { readonly count: number } {
  const box = { count: 0 }
  unsubscribes.push(skillChangeDetector.subscribe(() => { box.count += 1 }))
  return box
}

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await Bun.sleep(10)
  }
}

function writeUserHooks(command: string): void {
  writeFileSync(
    join(configDir, 'settings.json'),
    JSON.stringify({
      hooks: {
        ConfigChange: [{ matcher: 'skills', hooks: [{ type: 'command', command }] }],
      },
    }),
  )
  resetSettingsCache()
  resetHooksConfigSnapshot()
}

describe('watched paths', () => {
  test('watches user skills, user commands, project skills, project commands, then each --add-dir skills dir, in that order', async () => {
    const userSkills = mk(configDir, 'skills')
    const userCommands = mk(configDir, 'commands')
    const projectSkills = mk(projectDir, '.claudin', 'skills')
    const projectCommands = mk(projectDir, '.claudin', 'commands')
    const extraA = mk(root, 'extraA')
    const extraASkills = mk(extraA, '.claudin', 'skills')
    const extraB = mk(root, 'extraB')
    const extraBSkills = mk(extraB, '.claudin', 'skills')
    setAdditionalDirectoriesForClaudeMd([extraA, extraB])

    await skillChangeDetector.initialize()

    expect(watchCall().paths).toEqual([
      userSkills,
      userCommands,
      projectSkills,
      projectCommands,
      extraASkills,
      extraBSkills,
    ])
  })

  test('project dirs are resolved to absolute paths against process.cwd()', async () => {
    mk(projectDir, '.claudin', 'skills')
    const nested = mk(projectDir, 'sub')
    mk(nested, '.claudin', 'commands')
    process.chdir(nested)

    await skillChangeDetector.initialize()

    // The walk does not go up: only the cwd's own .claudin is watched.
    expect(watchCall().paths).toEqual([join(nested, '.claudin', 'commands')])
  })

  test('in a worktree of a project that keeps .claudin out of git, the main checkout’s are watched', async () => {
    const repo = makeCheckouts({ '.gitignore': '/.claudin\n' })
    try {
      writeFiles(repo.main, { '.claudin/skills/a/SKILL.md': 'A\n', '.claudin/commands/b.md': 'B\n' })
      const worktree = repo.addWorktree('feature')
      writeFiles(worktree, { '.claudin/skills/c/SKILL.md': 'C\n' })
      process.chdir(worktree)

      await skillChangeDetector.initialize()

      expect(watchCall().paths).toEqual([
        join(worktree, '.claudin', 'skills'),
        join(repo.main, '.claudin', 'skills'),
        join(repo.main, '.claudin', 'commands'),
      ])
    } finally {
      process.chdir(projectDir)
      repo.remove()
    }
  })

  test('a missing dir is skipped, never watched for later creation', async () => {
    const userCommands = mk(configDir, 'commands')
    const projectSkills = mk(projectDir, '.claudin', 'skills')
    const withSkills = mk(root, 'withSkills')
    const withSkillsDir = mk(withSkills, '.claudin', 'skills')
    const withoutSkills = mk(root, 'withoutSkills')
    // An --add-dir's commands dir is not watched, only its skills dir.
    mk(withoutSkills, '.claudin', 'commands')
    setAdditionalDirectoriesForClaudeMd([withoutSkills, withSkills, join(root, 'gone')])

    await skillChangeDetector.initialize()

    expect(watchCall().paths).toEqual([userCommands, projectSkills, withSkillsDir])
  })

  test('other agents\u2019 skill and command dirs are watched after ours, translated ones too', async () => {
    const claudeSkills = mk(projectDir, '.claude', 'skills')
    const claudeCommands = mk(projectDir, '.claude', 'commands')
    const opencodeSkills = mk(projectDir, '.opencode', 'skills')
    const agentsSkills = mk(projectDir, '.agents', 'skills')
    const opencodeCommands = mk(projectDir, '.opencode', 'command')
    const projectSkills = mk(projectDir, '.claudin', 'skills')

    await skillChangeDetector.initialize()

    expect(watchCall().paths).toEqual([
      projectSkills,
      agentsSkills,
      claudeSkills,
      opencodeSkills,
      claudeCommands,
      opencodeCommands,
    ])
  })

  test('another agent\u2019s dir linked to ours is watched once', async () => {
    const projectSkills = mk(projectDir, '.claudin', 'skills')
    mk(projectDir, '.claude')
    symlinkSync(projectSkills, join(projectDir, '.claude', 'skills'))

    await skillChangeDetector.initialize()

    expect(watchCall().paths).toEqual([projectSkills])
  })

  test('with nothing to watch, no watcher is created', async () => {
    setAdditionalDirectoriesForClaudeMd([join(root, 'nope')])

    await skillChangeDetector.initialize()

    expect(watchSpy).not.toHaveBeenCalled()
  })
})

describe('watcher options', () => {
  test('passes the timing overrides and the fixed options to chokidar', async () => {
    mk(projectDir, '.claudin', 'skills')

    await skillChangeDetector.initialize()

    const { options } = watchCall()
    expect(options).toMatchObject({
      persistent: false,
      ignoreInitial: true,
      depth: 2,
      awaitWriteFinish: { stabilityThreshold: 40, pollInterval: 10 },
      ignorePermissionErrors: true,
      usePolling: true, // Bun's fs.watch deadlock workaround
      interval: 20,
      atomic: true,
    })
  })

  test('without overrides, uses 1000/500ms write stability and a 2s poll', async () => {
    await skillChangeDetector.resetForTesting()
    mk(configDir, 'skills')

    await skillChangeDetector.initialize()

    const { options } = watchCall()
    expect(options.awaitWriteFinish).toEqual({ stabilityThreshold: 1000, pollInterval: 500 })
    expect(options.interval).toBe(2000)
  })

  test('ignores any path with a .git segment and special files', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    const ignored = watchCall().options.ignored as (
      path: string,
      stats?: { isFile(): boolean; isDirectory(): boolean },
    ) => boolean

    const file = { isFile: () => true, isDirectory: () => false }
    const dir = { isFile: () => false, isDirectory: () => true }
    const socket = { isFile: () => false, isDirectory: () => false }

    expect(ignored(['', 'p', '.git', 'HEAD'].join(sep))).toBe(true)
    expect(ignored(['', 'p', '.git'].join(sep), dir)).toBe(true)
    expect(ignored(['', 'p', '.gitignore'].join(sep), file)).toBe(false)
    expect(ignored(['', 'p', 'x.git', 'SKILL.md'].join(sep), file)).toBe(false)
    expect(ignored(['', 'p', 'skill', 'SKILL.md'].join(sep), file)).toBe(false)
    expect(ignored(['', 'p', 'skill'].join(sep), dir)).toBe(false)
    expect(ignored(['', 'p', 'sock'].join(sep), socket)).toBe(true)
  })

  test('listens to add, change and unlink only', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    const { watcher } = watchCall()

    expect(watcher.listenerCount('add')).toBe(1)
    expect(watcher.listenerCount('change')).toBe(1)
    expect(watcher.listenerCount('unlink')).toBe(1)
    expect(watcher.listenerCount('addDir')).toBe(0)
    expect(watcher.listenerCount('unlinkDir')).toBe(0)
  })
})

describe('initialize', () => {
  test('is a no-op the second time', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    await skillChangeDetector.initialize()

    expect(watchSpy).toHaveBeenCalledTimes(1)
  })

  test('stays initialized even when there was nothing to watch', async () => {
    await skillChangeDetector.initialize()
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()

    expect(watchSpy).not.toHaveBeenCalled()
  })

  test('does nothing after dispose until resetForTesting', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.dispose()
    await skillChangeDetector.initialize()
    expect(watchSpy).not.toHaveBeenCalled()

    await skillChangeDetector.resetForTesting(FAST)
    await skillChangeDetector.initialize()
    expect(watchSpy).toHaveBeenCalledTimes(1)
  })

  test('a dynamic skill load notifies subscribers without a debounce', async () => {
    await skillChangeDetector.initialize()
    const emits = countEmits()

    await addSkillDirectories([mk(projectDir, 'pkg', '.claudin', 'skills')])

    expect(emits.count).toBe(1)
  })
})

describe('change handling', () => {
  async function initWatching(): Promise<{ watcher: FSWatcher; skillsDir: string }> {
    const skillsDir = mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    return { watcher: watchCall().watcher, skillsDir }
  }

  test('a burst of add/change/unlink events reloads once, after the debounce', async () => {
    const { watcher, skillsDir } = await initWatching()
    const emits = countEmits()

    watcher.emit('add', join(skillsDir, 'a', 'SKILL.md'))
    watcher.emit('change', join(skillsDir, 'b', 'SKILL.md'))
    watcher.emit('unlink', join(skillsDir, 'c', 'SKILL.md'))
    expect(emits.count).toBe(0)

    await waitFor(() => emits.count > 0)
    await Bun.sleep(80)
    expect(emits.count).toBe(1)
  })

  test('each event restarts the debounce window', async () => {
    // Wide margins: a loaded machine can stall a sleep by tens of milliseconds.
    await skillChangeDetector.resetForTesting({ ...FAST, reloadDebounce: 400 })
    const { watcher, skillsDir } = await initWatching()
    const emits = countEmits()

    watcher.emit('change', join(skillsDir, 'a', 'SKILL.md'))
    await Bun.sleep(150)
    watcher.emit('change', join(skillsDir, 'a', 'SKILL.md'))
    await Bun.sleep(150)
    // 300ms after the first event, but only 150ms after the last one.
    expect(emits.count).toBe(0)

    await waitFor(() => emits.count > 0)
    expect(emits.count).toBe(1)
  })

  test('separate bursts reload separately', async () => {
    const { watcher, skillsDir } = await initWatching()
    const emits = countEmits()

    watcher.emit('change', join(skillsDir, 'a', 'SKILL.md'))
    await waitFor(() => emits.count === 1)
    watcher.emit('change', join(skillsDir, 'b', 'SKILL.md'))
    await waitFor(() => emits.count === 2)
  })

  test('the ConfigChange hook runs once per batch with source skills and the first path', async () => {
    const out = join(root, 'hook-input.jsonl')
    writeUserHooks(`cat >> '${out}'; echo >> '${out}'`)
    const { watcher, skillsDir } = await initWatching()
    const emits = countEmits()

    watcher.emit('add', join(skillsDir, 'first', 'SKILL.md'))
    watcher.emit('add', join(skillsDir, 'second', 'SKILL.md'))
    await waitFor(() => emits.count === 1)

    const inputs = readFileSync(out, 'utf8').trim().split('\n').filter(Boolean)
    expect(inputs).toHaveLength(1)
    const input = JSON.parse(inputs[0]!) as Record<string, unknown>
    expect(input).toMatchObject({
      hook_event_name: 'ConfigChange',
      source: 'skills',
      file_path: join(skillsDir, 'first', 'SKILL.md'),
    })
  })

  test('a blocking ConfigChange hook (exit 2) stops the reload', async () => {
    const marker = join(root, 'blocked')
    writeUserHooks(`touch '${marker}'; exit 2`)
    const { watcher, skillsDir } = await initWatching()
    const emits = countEmits()

    watcher.emit('change', join(skillsDir, 'a', 'SKILL.md'))
    await waitFor(() => existsSync(marker))
    await Bun.sleep(150)

    expect(emits.count).toBe(0)
  })

  test('a real SKILL.md written under a watched dir triggers a reload', async () => {
    const { watcher, skillsDir } = await initWatching()
    await new Promise<void>(resolve => watcher.once('ready', () => resolve()))
    const emits = countEmits()

    mk(skillsDir, 'fresh')
    writeFileSync(join(skillsDir, 'fresh', 'SKILL.md'), '---\nname: fresh\n---\nbody\n')

    await waitFor(() => emits.count > 0, 8000)
    expect(emits.count).toBe(1)
  }, 15000)
})

describe('dispose', () => {
  test('closes the watcher, drops a pending reload and every subscriber', async () => {
    const skillsDir = mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    const { watcher } = watchCall()
    const emits = countEmits()

    watcher.emit('change', join(skillsDir, 'a', 'SKILL.md'))
    await skillChangeDetector.dispose()
    expect(watcher.closed).toBe(true)

    await Bun.sleep(80)
    expect(emits.count).toBe(0)

    // Subscribers were cleared: a later dynamic load reaches nobody here.
    await skillChangeDetector.resetForTesting(FAST)
    await addSkillDirectories([mk(projectDir, 'pkg', '.claudin', 'skills')])
    expect(emits.count).toBe(0)
  })

  test('resolves when there is no watcher', async () => {
    await expect(skillChangeDetector.dispose()).resolves.toBeUndefined()
  })

  test('resetForTesting closes a live watcher and drops a pending reload', async () => {
    const skillsDir = mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    const { watcher } = watchCall()
    let fired = 0
    unsubscribes.push(skillChangeDetector.subscribe(() => { fired += 1 }))

    watcher.emit('change', join(skillsDir, 'a', 'SKILL.md'))
    await skillChangeDetector.resetForTesting(FAST)
    expect(watcher.closed).toBe(true)

    await Bun.sleep(80)
    expect(fired).toBe(0)
  })
})

describe('rewatch and reloadSkillsNow', () => {
  test('rewatch points a new watcher at the dirs as they are now, and keeps the subscribers', async () => {
    const projectSkills = mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    const first = watchCall().watcher
    const emits = countEmits()

    const claudeSkills = mk(projectDir, '.claude', 'skills')
    await skillChangeDetector.rewatch()

    expect(first.closed).toBe(true)
    expect(watchSpy).toHaveBeenCalledTimes(2)
    const [paths] = watchSpy.mock.calls[1]!
    expect(paths).toEqual([projectSkills, claudeSkills])

    const second = watchSpy.mock.results[1]!.value as FSWatcher
    second.emit('change', join(claudeSkills, 'a', 'SKILL.md'))
    await Bun.sleep(80)
    expect(emits.count).toBe(1)
  })

  test('rewatch does nothing before initialize or after dispose', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.rewatch()
    expect(watchSpy).not.toHaveBeenCalled()

    await skillChangeDetector.initialize()
    await skillChangeDetector.dispose()
    await skillChangeDetector.rewatch()
    expect(watchSpy).toHaveBeenCalledTimes(1)
  })

  test('two rewatches at once take turns, and dispose closes the watcher they leave', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()

    await Promise.all([skillChangeDetector.rewatch(), skillChangeDetector.rewatch()])

    const watchers = watchSpy.mock.results.map(result => result.value as FSWatcher)
    expect(watchers).toHaveLength(3)
    expect(watchers.map(watcher => watcher.closed)).toEqual([true, true, false])
    await skillChangeDetector.dispose()
    expect(watchers[2]!.closed).toBe(true)
  })

  test('reloadSkillsNow tells the subscribers at once', () => {
    const emits = countEmits()
    skillChangeDetector.reloadSkillsNow()
    expect(emits.count).toBe(1)
  })

  test('followSession watches where the session went and keeps the names already announced', async () => {
    mk(projectDir, '.claudin', 'skills')
    await skillChangeDetector.initialize()
    const emits = countEmits()
    _seedSentSkillNamesForTests('', ['announced'])
    const there = mk(root, 'there', '.claudin', 'skills')
    process.chdir(join(root, 'there'))

    skillChangeDetector.followSession()
    // Not in the middle of the move, which has more to change (cd.ts).
    expect(emits.count).toBe(0)
    // Rewatches take turns: after this one, the one it started is done.
    await skillChangeDetector.rewatch()
    expect(emits.count).toBe(1)

    expect(watchSpy.mock.calls.slice(1).map(([paths]) => paths)).toEqual([[there], [there]])
    expect(_getSkillLatchSnapshotForTests().sentByAgent).toEqual({ '': ['announced'] })
    resetSentSkillNames()
  })
})
