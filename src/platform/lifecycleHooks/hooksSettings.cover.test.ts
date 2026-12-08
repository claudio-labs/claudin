/**
 * Characterization of the /hooks data layer: hook identity, display strings,
 * the per-source listing in getAllHooks, and matcher ordering.
 *
 * Settings are fed through the settings layer's own per-source cache
 * (`setCachedSettingsForSource`), so no file is read or written and nothing is
 * mocked; `resetSettingsCache()` puts it back. getAllHooks also resolves each
 * source's file path to skip a file it already listed, so the config dir and
 * the original cwd are pointed at a temp dir and restored afterwards.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getOriginalCwd, getSessionId, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import type { HookEvent } from 'src/platform/entrypoints/agentSdkTypes.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
} from 'src/platform/settings/settingsCache.js'
import type { HookCommand, HooksSettings, SettingsJson } from 'src/platform/settings/types.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import {
  getAllHooks,
  getHookDisplayText,
  hookSourceDescriptionDisplayString,
  hookSourceHeaderDisplayString,
  hookSourceInlineDisplayString,
  isHookEqual,
  sortMatchersByPriority,
  type HookSource,
  type IndividualHookConfig,
} from 'src/platform/lifecycleHooks/hooksSettings.js'

const cmd = (command: string, extra: Partial<HookCommand> = {}): HookCommand =>
  ({ type: 'command', command, ...extra }) as HookCommand

describe('isHookEqual', () => {
  test('different types are never equal', () => {
    expect(isHookEqual(cmd('a'), { type: 'prompt', prompt: 'a' } as HookCommand)).toBe(false)
  })

  test('command: same command, default shell is bash, if is part of identity', () => {
    expect(isHookEqual(cmd('a'), cmd('a'))).toBe(true)
    expect(isHookEqual(cmd('a'), cmd('a', { shell: 'bash' }))).toBe(true)
    expect(isHookEqual(cmd('a'), cmd('a', { shell: 'powershell' }))).toBe(false)
    expect(isHookEqual(cmd('a'), cmd('b'))).toBe(false)
    expect(isHookEqual(cmd('a', { if: 'Bash(git *)' }), cmd('a'))).toBe(false)
    expect(isHookEqual(cmd('a', { if: '' }), cmd('a'))).toBe(true)
    // timeout is not part of identity
    expect(isHookEqual(cmd('a', { timeout: 5 }), cmd('a', { timeout: 9 }))).toBe(true)
  })

  test('prompt and agent compare the prompt; http compares the url', () => {
    const p = (prompt: string) => ({ type: 'prompt', prompt }) as HookCommand
    const ag = (prompt: string) => ({ type: 'agent', prompt }) as HookCommand
    const h = (url: string) => ({ type: 'http', url }) as HookCommand
    expect(isHookEqual(p('x'), p('x'))).toBe(true)
    expect(isHookEqual(p('x'), p('y'))).toBe(false)
    expect(isHookEqual(ag('x'), ag('x'))).toBe(true)
    expect(isHookEqual(ag('x'), ag('y'))).toBe(false)
    expect(isHookEqual(h('http://a'), h('http://a'))).toBe(true)
    expect(isHookEqual(h('http://a'), h('http://b'))).toBe(false)
  })

  test('function hooks are never equal, not even to themselves', () => {
    const f = { type: 'function' as const }
    expect(isHookEqual(f, f)).toBe(false)
  })
})

describe('getHookDisplayText', () => {
  test('statusMessage wins when set and non-empty', () => {
    expect(getHookDisplayText(cmd('run.sh', { statusMessage: 'Linting' }))).toBe('Linting')
    expect(getHookDisplayText(cmd('run.sh', { statusMessage: '' }))).toBe('run.sh')
  })

  test('falls back per type', () => {
    expect(getHookDisplayText(cmd('run.sh'))).toBe('run.sh')
    expect(getHookDisplayText({ type: 'prompt', prompt: 'P' } as HookCommand)).toBe('P')
    expect(getHookDisplayText({ type: 'agent', prompt: 'A' } as HookCommand)).toBe('A')
    expect(getHookDisplayText({ type: 'http', url: 'http://u' } as HookCommand)).toBe('http://u')
    expect(getHookDisplayText({ type: 'callback' })).toBe('callback')
    expect(getHookDisplayText({ type: 'function' })).toBe('function')
  })
})

describe('hook source display strings', () => {
  const ALL: HookSource[] = [
    'userSettings',
    'projectSettings',
    'localSettings',
    'pluginHook',
    'sessionHook',
    'builtinHook',
    'policySettings',
  ]

  test('description', () => {
    expect(ALL.map(source => hookSourceDescriptionDisplayString(source))).toEqual([
      'User settings (~/.claudin/settings.json)',
      'Project settings (.claudin/settings.json)',
      'Local settings (.claudin/settings.local.json)',
      'Plugin hooks (~/.claudin/plugins/*/hooks/hooks.json)',
      'Session hooks (in-memory, temporary)',
      'Built-in hooks (registered internally by Claude Code)',
      // No case for policySettings: the raw source name falls through.
      'policySettings',
    ])
  })

  test('header', () => {
    expect(ALL.map(hookSourceHeaderDisplayString)).toEqual([
      'User Settings',
      'Project Settings',
      'Local Settings',
      'Plugin Hooks',
      'Session Hooks',
      'Built-in Hooks',
      'policySettings',
    ])
  })

  test('inline', () => {
    expect(ALL.map(hookSourceInlineDisplayString)).toEqual([
      'User',
      'Project',
      'Local',
      'Plugin',
      'Session',
      'Built-in',
      'policySettings',
    ])
  })
})

describe('getAllHooks', () => {
  let root: string
  const savedCwd = getOriginalCwd()
  const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'hooks-settings-cover-'))
  })

  beforeEach(() => {
    resetSettingsCache()
    setOriginalCwd(join(root, 'proj'))
    process.env.CLAUDIN_CONFIG_DIR = join(root, 'cfg')
  })

  afterEach(() => {
    resetSettingsCache()
    setOriginalCwd(savedCwd)
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function seed(sources: Partial<Record<SettingSource, SettingsJson | null>>): void {
    for (const source of [
      'policySettings',
      'userSettings',
      'projectSettings',
      'localSettings',
    ] as SettingSource[]) {
      setCachedSettingsForSource(source, sources[source] ?? null)
    }
  }

  const hooksOf = (event: HookEvent, matcher: string | undefined, ...commands: string[]): HooksSettings =>
    ({
      [event]: [{ ...(matcher === undefined ? {} : { matcher }), hooks: commands.map(c => cmd(c)) }],
    }) as HooksSettings

  function appStateWithSessionHooks(
    sessionHooks: Record<string, unknown> | undefined,
  ): AppState {
    const map = new Map()
    if (sessionHooks) map.set(getSessionId(), { hooks: sessionHooks })
    return { sessionHooks: map } as unknown as AppState
  }

  const EMPTY = appStateWithSessionHooks(undefined)

  const summary = (hooks: IndividualHookConfig[]) =>
    hooks.map(h => [h.source, h.event, h.matcher, getHookDisplayText(h.config)])

  test('lists user, project and local hooks in that order, tagged by source', () => {
    seed({
      userSettings: { hooks: hooksOf('PreToolUse', 'Bash', 'user.sh') },
      projectSettings: {
        hooks: {
          ...hooksOf('PostToolUse', 'Edit', 'proj-a.sh', 'proj-b.sh'),
          ...hooksOf('Stop', undefined, 'proj-stop.sh'),
        },
      },
      localSettings: { hooks: hooksOf('SessionStart', 'startup', 'local.sh') },
    })
    expect(summary(getAllHooks(EMPTY))).toEqual([
      ['userSettings', 'PreToolUse', 'Bash', 'user.sh'],
      ['projectSettings', 'PostToolUse', 'Edit', 'proj-a.sh'],
      ['projectSettings', 'PostToolUse', 'Edit', 'proj-b.sh'],
      ['projectSettings', 'Stop', undefined, 'proj-stop.sh'],
      ['localSettings', 'SessionStart', 'startup', 'local.sh'],
    ])
  })

  test('policy hooks are never listed, and sources without hooks are skipped', () => {
    seed({
      policySettings: { hooks: hooksOf('PreToolUse', 'Bash', 'managed.sh') },
      userSettings: {},
      projectSettings: null,
      localSettings: { hooks: hooksOf('Stop', '', 'local.sh') },
    })
    expect(summary(getAllHooks(EMPTY))).toEqual([['localSettings', 'Stop', '', 'local.sh']])
  })

  test('allowManagedHooksOnly hides every settings hook but keeps session hooks', () => {
    seed({
      policySettings: {
        allowManagedHooksOnly: true,
        hooks: hooksOf('PreToolUse', 'Bash', 'managed.sh'),
      },
      userSettings: { hooks: hooksOf('PreToolUse', 'Bash', 'user.sh') },
    })
    const state = appStateWithSessionHooks({
      Stop: [{ matcher: '', hooks: [{ hook: cmd('session.sh') }] }],
    })
    expect(summary(getAllHooks(state))).toEqual([['sessionHook', 'Stop', '', 'session.sh']])
  })

  test('session hooks come after settings hooks; function hooks are dropped', () => {
    seed({ projectSettings: { hooks: hooksOf('Stop', '', 'proj.sh') } })
    const state = appStateWithSessionHooks({
      PreToolUse: [
        {
          matcher: 'Write',
          hooks: [
            { hook: cmd('session.sh') },
            {
              hook: { type: 'function', callback: () => true, errorMessage: 'x' },
            },
          ],
        },
      ],
    })
    expect(summary(getAllHooks(state))).toEqual([
      ['projectSettings', 'Stop', '', 'proj.sh'],
      ['sessionHook', 'PreToolUse', 'Write', 'session.sh'],
    ])
  })

  test('session hooks of another session id are not listed', () => {
    seed({})
    const map = new Map([
      ['some-other-session', { hooks: { Stop: [{ matcher: '', hooks: [{ hook: cmd('x') }] }] } }],
    ])
    expect(getAllHooks({ sessionHooks: map } as unknown as AppState)).toEqual([])
  })

  test('when user and project settings resolve to the same file, it is listed once (as user)', () => {
    // Running from the config home's parent: ~/.claudin/settings.json is both
    // the user file and <cwd>/.claudin/settings.json.
    setOriginalCwd(root)
    process.env.CLAUDIN_CONFIG_DIR = join(root, '.claudin')
    seed({
      userSettings: { hooks: hooksOf('Stop', '', 'shared.sh') },
      projectSettings: { hooks: hooksOf('Stop', '', 'shared.sh') },
      localSettings: { hooks: hooksOf('Stop', '', 'local.sh') },
    })
    expect(summary(getAllHooks(EMPTY))).toEqual([
      ['userSettings', 'Stop', '', 'shared.sh'],
      ['localSettings', 'Stop', '', 'local.sh'],
    ])
  })
})

describe('sortMatchersByPriority', () => {
  const entry = (source: HookSource): IndividualHookConfig => ({
    event: 'PreToolUse',
    config: cmd('x'),
    source,
  })

  test('orders by the highest-priority source: local, project, user, then plugin/builtin', () => {
    const byMatcher = {
      PreToolUse: {
        plug: [entry('pluginHook')],
        user: [entry('userSettings')],
        proj: [entry('projectSettings')],
        local: [entry('localSettings')],
        built: [entry('builtinHook')],
        mixed: [entry('userSettings'), entry('localSettings')],
      },
    }
    expect(
      sortMatchersByPriority(
        ['plug', 'user', 'proj', 'local', 'built', 'mixed'],
        byMatcher,
        'PreToolUse',
      ),
    ).toEqual(['local', 'mixed', 'proj', 'user', 'built', 'plug'])
  })

  test('ties break by matcher name; the input array is not mutated', () => {
    const byMatcher = {
      PreToolUse: { b: [entry('userSettings')], a: [entry('userSettings')] },
    }
    const input = ['b', 'a']
    expect(sortMatchersByPriority(input, byMatcher, 'PreToolUse')).toEqual(['a', 'b'])
    expect(input).toEqual(['b', 'a'])
  })

  test('a matcher with no hooks for the event sorts last (Math.min() of nothing is Infinity)', () => {
    const byMatcher = { PreToolUse: { a: [entry('pluginHook')] } }
    expect(sortMatchersByPriority(['ghost', 'a'], byMatcher, 'PreToolUse')).toEqual([
      'a',
      'ghost',
    ])
    expect(sortMatchersByPriority(['b', 'a'], {}, 'Stop')).toEqual(['a', 'b'])
  })

  test('LATENT: sessionHook/policySettings sources have no priority, so NaN disables the name tie-break', () => {
    // sourcePriority has no entry for them -> undefined -> Math.min = NaN.
    // NaN !== NaN, so the comparator returns NaN (treated as "equal") and the
    // localeCompare fallback is never reached: input order survives.
    const byMatcher = {
      PreToolUse: { z: [entry('sessionHook')], a: [entry('sessionHook')] },
    }
    expect(sortMatchersByPriority(['z', 'a'], byMatcher, 'PreToolUse')).toEqual(['z', 'a'])
  })
})
