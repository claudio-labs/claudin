/**
 * `/harness` over a throwaway project: settings come from its real files, the
 * picker element it returns is driven through its callbacks. A change of
 * harness starts the session refresh in the background; every test that
 * makes one waits for it, so it never runs on into the next test.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import type * as React from 'react'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import type { SetAppState } from 'src/agent/Task.js'
import {
  applyHarness,
  call,
  describeChoice,
  parseHarnessArg,
} from 'src/commands/harness/harness.js'
import {
  getCwdState,
  getOriginalCwd,
  setCwdState,
  setFlagSettingsInline,
  setOriginalCwd,
} from 'src/platform/bootstrap/state.js'
import { makeGitProject } from 'src/platform/foreignConfig/__testutils__/gitProject.js'
import { detectProjectHarnesses } from 'src/platform/foreignConfig/harnesses.js'
import { getHarness } from 'src/platform/foreignConfig/inPlace.js'
import { clearForeignAgentCaches } from 'src/platform/foreignConfig/refresh.js'
import type { HarnessPickerProps } from 'src/platform/foreignConfig/ui/HarnessPicker.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

let root: string
let project: string
const savedCwd = getCwdState()
const savedOriginalCwd = getOriginalCwd()
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const localSettings = (): string => join(project, '.claudin', 'settings.local.json')

function write(relative: string, content: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/**
 * The app state a command writes to. `refreshed` settles when the agent
 * definitions are swapped in, the last step of the refresh a new harness
 * starts.
 */
function appState(): { setAppState: SetAppState; refreshed: Promise<void>; state: () => AppState } {
  let state = getDefaultAppState()
  let markRefreshed = (): void => {}
  const refreshed = new Promise<void>(resolve => {
    markRefreshed = resolve
  })
  const setAppState: SetAppState = updater => {
    const next = updater(state)
    if (next.agentDefinitions !== state.agentDefinitions) markRefreshed()
    state = next
  }
  return { setAppState, refreshed, state: () => state }
}

type Done = { result?: string; display?: string }

/** Runs `/harness <args>` and returns what it rendered and what it reported. */
async function run(
  args: string,
): Promise<{ node: React.ReactNode; done: Done[]; app: ReturnType<typeof appState> }> {
  const done: Done[] = []
  const app = appState()
  const node = await call(
    (result, options) => done.push({ result, display: options?.display }),
    { setAppState: app.setAppState } as never,
    args,
  )
  return { node, done, app }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'harness-command-')))
  project = makeGitProject(join(root, 'project'))
  mkdirSync(join(root, 'config'))
  process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
  setOriginalCwd(project)
  setCwdState(project)
  resetSettingsCache()
  write('CLAUDE.md', '# Claude\n')
  write('.claude/rules/r.md', 'Always.\n')
  write('GEMINI.md', '# Gemini\n')
})

afterEach(() => {
  setFlagSettingsInline(null)
  clearForeignAgentCaches()
  resetSettingsCache()
  setCwdState(savedCwd)
  setOriginalCwd(savedOriginalCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

describe('parseHarnessArg', () => {
  test('an agent id, all or none, in any case', () => {
    expect(parseHarnessArg(' Claude ')).toBe('claude')
    expect(parseHarnessArg('ALL')).toBe('all')
    expect(parseHarnessArg('none')).toBe('none')
    expect(parseHarnessArg('Claude Code')).toBeNull()
    expect(parseHarnessArg('vim')).toBeNull()
  })
})

describe('describeChoice', () => {
  test('names what the session reads from now on', async () => {
    const harnesses = await detectProjectHarnesses(project)
    expect(describeChoice('claude', harnesses, project)).toBe(
      'Reading Claude Code: CLAUDE.md · 1 rule',
    )
    expect(describeChoice('all', harnesses, project)).toBe("Reading every agent's project config")
    expect(describeChoice('none', harnesses, project)).toBe(
      "Reading no other agent's project config: only .claudin/, AGENTS.md or CLAUDE.md, and .agents/skills",
    )
    expect(describeChoice('cursor', harnesses, project)).toBe(
      "Reading Cursor's project config (none in this project yet)",
    )
  })
})

describe('applyHarness', () => {
  test('saves to settings.local.json, applies it like a settings edit, and says what loads', async () => {
    const harnesses = await detectProjectHarnesses(project)
    const app = appState()
    expect(applyHarness('gemini', harnesses, project, app.setAppState)).toBe(
      'Reading Gemini CLI: GEMINI.md (saved to .claudin/settings.local.json)',
    )
    await app.refreshed
    expect(JSON.parse(readFileSync(localSettings(), 'utf-8'))).toEqual({ harness: 'gemini' })
    expect(app.state().settings.harness).toBe('gemini')
  })

  test('says so when it cannot save', () => {
    write('.claudin/settings.local.json', '{ not json')
    expect(applyHarness('gemini', [], project, () => {})).toStartWith('Could not save the harness: ')
  })

  test('under --settings that set another harness: saved, but the message names the one in effect', async () => {
    setFlagSettingsInline({ harness: 'gemini' })
    resetSettingsCache()
    const harnesses = await detectProjectHarnesses(project)

    const message = applyHarness('claude', harnesses, project, appState().setAppState)

    expect(JSON.parse(readFileSync(localSettings(), 'utf-8'))).toEqual({ harness: 'claude' })
    expect(getHarness()).toBe('gemini')
    expect(message).toBe(
      'Saved "claude" to .claudin/settings.local.json, but --settings sets harness to "gemini", which wins. Reading Gemini CLI: GEMINI.md',
    )
  })
})

describe('/harness', () => {
  test('with an agent: saves it and reports, no picker', async () => {
    const { node, done, app } = await run('claude')
    expect(node).toBeNull()
    expect(done).toEqual([
      {
        result: 'Reading Claude Code: CLAUDE.md · 1 rule (saved to .claudin/settings.local.json)',
        display: 'system',
      },
    ])
    await app.refreshed
    expect(JSON.parse(readFileSync(localSettings(), 'utf-8'))).toEqual({ harness: 'claude' })
  })

  test('with something else: lists what it takes', async () => {
    const { node, done } = await run('vim')
    expect(node).toBeNull()
    expect(done[0]!.result).toBe(
      'Unknown harness "vim". Use one of: claude, openclaude, codex, gemini, qwen, opencode, kimi, cursor, all, none',
    )
  })

  test('with nothing from another agent here: nothing to choose', async () => {
    rmSync(join(project, '.claude'), { recursive: true })
    rmSync(join(project, 'GEMINI.md'))
    const { node, done } = await run('')
    expect(node).toBeNull()
    expect(done[0]!.result).toBe("No other agent's project config here: nothing to choose.")
  })

  test('with one agent here: the picker still opens, to choose it, All or None', async () => {
    rmSync(join(project, 'GEMINI.md'))
    const { node } = await run('')
    const picker = node as React.ReactElement<HarnessPickerProps>
    expect(picker.props.harnesses.map(h => h.id)).toEqual(['claude'])
  })

  test('reads the session\u2019s directory, not where the shell has moved to', async () => {
    setCwdState(makeGitProject(join(root, 'elsewhere')))
    const { node } = await run('')
    const picker = node as React.ReactElement<HarnessPickerProps>
    expect(picker.props.harnesses.map(h => h.id)).toEqual(['claude', 'gemini'])
    expect(picker.props.cwd).toBe(project)
  })

  test('alone: the picker, on the current choice; a pick is saved', async () => {
    write('.claudin/settings.local.json', JSON.stringify({ harness: 'gemini' }))
    resetSettingsCache()
    const { node, done, app } = await run('  ')
    const picker = node as React.ReactElement<HarnessPickerProps>

    expect(picker.props.current).toBe('gemini')
    expect(picker.props.harnesses.map(h => h.id)).toEqual(['claude', 'gemini'])

    picker.props.onChoose('claude')
    expect(done[0]!.result).toBe(
      'Reading Claude Code: CLAUDE.md · 1 rule (saved to .claudin/settings.local.json)',
    )
    await app.refreshed
    expect(JSON.parse(readFileSync(localSettings(), 'utf-8'))).toEqual({ harness: 'claude' })
  })

  test('alone, cancelled: unchanged', async () => {
    const { node, done } = await run('')
    ;(node as React.ReactElement<HarnessPickerProps>).props.onCancel()
    expect(done).toEqual([{ result: 'Harness unchanged', display: 'system' }])
  })
})
