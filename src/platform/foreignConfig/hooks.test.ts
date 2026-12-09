/**
 * Claude Code's project hooks, run in place: what is read, what gates it, and
 * the environment such a hook runs with. Fixtures are real files under a temp
 * project the original cwd and project root point at; the settings readers
 * are spied only where a policy is under test, and everything is put back.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import * as os from 'os'
import { dirname, join } from 'path'

import {
  getAllowedSettingSources,
  getOriginalCwd,
  getProjectRoot,
  setAllowedSettingSources,
  setOriginalCwd,
  setProjectRoot,
} from 'src/platform/bootstrap/state.js'
import { claudeCodeVars, isClaudeHook } from 'src/platform/foreignConfig/claudeVars.js'
import { mergeHooks, readForeignProjectHooks } from 'src/platform/foreignConfig/hooks.js'
import {
  getAllHooks,
  hookSourceDescriptionDisplayString,
  sortMatchersByPriority,
  type IndividualHookConfig,
} from 'src/platform/lifecycleHooks/hooksSettings.js'
import { execCommandHook } from 'src/platform/lifecycleHooks/runners.js'
import { getHooksSources } from 'src/permissions/ui/trust/utils.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import type { HookCommand, HooksSettings, SettingsJson } from 'src/platform/settings/types.js'
import type { AppState } from 'src/terminal/state/AppState.js'

// A non-literal specifier: tsc does not resolve a query string, bun does. Other
// suites mock.module the snapshot module; this loads an unmocked instance.
const FRESH_INSTANCE: string = 'src/platform/lifecycleHooks/hooksConfigSnapshot.js?foreign'
const snapshot: typeof import('src/platform/lifecycleHooks/hooksConfigSnapshot.js') =
  await import(FRESH_INSTANCE)

const roots: string[] = []
let project: string
const savedOriginalCwd = getOriginalCwd()
const savedProjectRoot = getProjectRoot()
const savedSources = getAllowedSettingSources()
const spies: Array<{ mockRestore(): void }> = []

function write(relative: string, content: unknown): string {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

const hooksOf = (command: string): HooksSettings => ({
  PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command }] }],
})

function commands(hooks: HooksSettings): string[] {
  return Object.values(hooks).flatMap(matchers =>
    (matchers ?? []).flatMap(m => m.hooks.map(h => (h.type === 'command' ? h.command : h.type))),
  )
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'foreign-hooks-')))
  roots.push(project)
  setOriginalCwd(project)
  setProjectRoot(project)
  resetSettingsCache()
  snapshot.resetHooksConfigSnapshot()
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  setOriginalCwd(savedOriginalCwd)
  setProjectRoot(savedProjectRoot)
  setAllowedSettingSources(savedSources)
  resetSettingsCache()
  snapshot.resetHooksConfigSnapshot()
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('readForeignProjectHooks', () => {
  test('reads the hooks of .claude/settings.json and settings.local.json, marked', () => {
    const shared = write('.claude/settings.json', { hooks: hooksOf('shared.sh'), model: 'opus' })
    const local = write('.claude/settings.local.json', { hooks: hooksOf('local.sh') })

    const files = readForeignProjectHooks(project, ['claude'])

    expect(files.map(f => [f.path, f.source, commands(f.hooks)])).toEqual([
      [shared, 'projectSettings', ['shared.sh']],
      [local, 'localSettings', ['local.sh']],
    ])
    expect(isClaudeHook(files[0]!.hooks.PostToolUse![0]!.hooks[0]!)).toBe(true)
  })

  test('reads openclaude\u2019s project settings too', () => {
    write('.openclaude/settings.json', { hooks: hooksOf('oc.sh') })
    expect(readForeignProjectHooks(project, ['openclaude']).map(f => commands(f.hooks))).toEqual([
      ['oc.sh'],
    ])
  })

  test('skips a disabled agent, an agent with no hook format, a missing or broken file', () => {
    write('.claude/settings.json', { hooks: hooksOf('shared.sh') })
    write('.openclaude/settings.json', '{ not json')
    expect(readForeignProjectHooks(project, ['openclaude', 'opencode', 'cursor'])).toEqual([])
  })

  test('skips invalid hooks, empty hooks and a file that disables its own hooks', () => {
    write('.claude/settings.json', { hooks: { PostToolUse: 'not a list' } })
    write('.claude/settings.local.json', { hooks: { Stop: [] } })
    write('.openclaude/settings.json', { disableAllHooks: true, hooks: hooksOf('off.sh') })
    expect(readForeignProjectHooks(project, ['claude', 'openclaude'])).toEqual([])
  })

  test('reads nothing at the home directory, where .claude/ is Claude Code\u2019s user config', () => {
    write('.claude/settings.json', { hooks: hooksOf('user.sh') })
    spies.push(spyOn(os, 'homedir').mockReturnValue(project))
    expect(readForeignProjectHooks(project, ['claude'])).toEqual([])
  })

  test('follows the projectSettings and localSettings switches', () => {
    write('.claude/settings.json', { hooks: hooksOf('shared.sh') })
    write('.claude/settings.local.json', { hooks: hooksOf('local.sh') })

    setAllowedSettingSources(['userSettings', 'projectSettings'])
    expect(readForeignProjectHooks(project, ['claude']).map(f => f.source)).toEqual([
      'projectSettings',
    ])
    setAllowedSettingSources(['userSettings', 'localSettings'])
    expect(readForeignProjectHooks(project, ['claude']).map(f => f.source)).toEqual([
      'localSettings',
    ])
  })
})

describe('mergeHooks', () => {
  test('appends each event\u2019s matchers after the base ones', () => {
    const merged = mergeHooks(hooksOf('ours.sh'), [
      hooksOf('theirs.sh'),
      { Stop: [{ hooks: [{ type: 'command', command: 'stop.sh' }] }] },
    ])
    expect(commands(merged)).toEqual(['ours.sh', 'theirs.sh', 'stop.sh'])
  })

  test('returns the base itself when there is nothing to add', () => {
    const base = hooksOf('ours.sh')
    expect(mergeHooks(base, [])).toBe(base)
  })
})

describe('the hooks snapshot', () => {
  function settle(policy: SettingsJson | null, merged: SettingsJson): HooksSettings {
    spies.push(
      spyOn(settingsModule, 'getSettingsForSource').mockImplementation(source =>
        source === 'policySettings' ? policy : null,
      ),
      spyOn(settingsModule, 'getInitialSettings').mockImplementation(() => merged),
    )
    snapshot.captureHooksConfigSnapshot()
    return snapshot.getHooksConfigFromSnapshot() ?? {}
  }

  test('Claude Code\u2019s project hooks run after ours', () => {
    write('.claude/settings.json', { hooks: hooksOf('theirs.sh') })
    expect(commands(settle(null, { hooks: hooksOf('ours.sh') }))).toEqual(['ours.sh', 'theirs.sh'])
  })

  test('managed disableAllHooks and allowManagedHooksOnly cut them', () => {
    write('.claude/settings.json', { hooks: hooksOf('theirs.sh') })
    expect(commands(settle({ disableAllHooks: true }, {}))).toEqual([])
    for (const spy of spies.splice(0)) spy.mockRestore()
    expect(commands(settle({ allowManagedHooksOnly: true, hooks: hooksOf('managed.sh') }, {}))).toEqual([
      'managed.sh',
    ])
  })

  test('our own disableAllHooks cuts them', () => {
    write('.claude/settings.json', { hooks: hooksOf('theirs.sh') })
    expect(commands(settle(null, { disableAllHooks: true }))).toEqual([])
  })

  test('a harness other than claude leaves them out', () => {
    write('.claude/settings.json', { hooks: hooksOf('theirs.sh') })
    expect(commands(settle(null, { harness: 'none' }))).toEqual([])
    expect(commands(settle(null, { harness: 'gemini' }))).toEqual([])
  })
})

describe('a hook written for Claude Code', () => {
  async function projectDirSeenBy(hook: HookCommand & { type: 'command' }): Promise<string> {
    const result = await execCommandHook(
      hook,
      'PostToolUse',
      'foreign-hook',
      '{"hook_event_name":"PostToolUse"}',
      new AbortController().signal,
      'foreign-hook-id',
    )
    return result.stdout
  }

  const printProjectDir = `printf "%s|%s" "\${${claudeCodeVars.projectDir}-unset}" "$CLAUDIN_PROJECT_DIR"`

  test('runs with the project dir under Claude Code\u2019s name too', async () => {
    write('.claude/settings.json', { hooks: hooksOf(printProjectDir) })
    const [file] = readForeignProjectHooks(project, ['claude'])
    const hook = file!.hooks.PostToolUse![0]!.hooks[0] as HookCommand & { type: 'command' }

    expect(await projectDirSeenBy(hook)).toBe(`${project}|${project}`)
  })

  test('our own hook does not get it', async () => {
    expect(await projectDirSeenBy({ type: 'command', command: printProjectDir })).toBe(
      `unset|${project}`,
    )
  })
})

describe('where /hooks and the trust dialog show them', () => {
  test('/hooks lists them under their own read-only source', () => {
    write('.claude/settings.json', { hooks: hooksOf('theirs.sh') })
    const state = { sessionHooks: new Map() } as unknown as AppState

    expect(
      getAllHooks(state)
        .filter(h => h.source === 'foreignSettings')
        .map(h => [h.event, h.matcher, h.config.type === 'command' ? h.config.command : '']),
    ).toEqual([['PostToolUse', 'Edit', 'theirs.sh']])
  })

  test('the trust dialog names the file', () => {
    write('.claude/settings.json', { hooks: hooksOf('theirs.sh') })
    expect(getHooksSources()).toEqual(['.claude/settings.json'])
  })

  test('/hooks names the file a hook came from, settings.local.json included', () => {
    write('.claude/settings.local.json', { hooks: hooksOf('local.sh') })
    const state = { sessionHooks: new Map() } as unknown as AppState
    const [hook] = getAllHooks(state).filter(h => h.source === 'foreignSettings')

    expect(hookSourceDescriptionDisplayString(hook!.source, hook!.filePath)).toBe(
      'Claude Code project settings (.claude/settings.local.json), read in place',
    )
  })

  test('/hooks orders their matchers after ours and before plugins', () => {
    const hook = (matcher: string, source: IndividualHookConfig['source']): IndividualHookConfig => ({
      event: 'PostToolUse',
      config: { type: 'command', command: `${matcher}.sh` } as HookCommand,
      matcher,
      source,
    })
    const byMatcher = {
      PostToolUse: {
        Plugin: [hook('Plugin', 'pluginHook')],
        Theirs: [hook('Theirs', 'foreignSettings')],
        Ours: [hook('Ours', 'projectSettings')],
      },
    }

    expect(sortMatchersByPriority(['Plugin', 'Theirs', 'Ours'], byMatcher, 'PostToolUse')).toEqual([
      'Ours',
      'Theirs',
      'Plugin',
    ])
  })
})
