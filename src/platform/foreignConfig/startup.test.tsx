/**
 * The startup harness question, with the dialog answered by a stand-in that
 * renders the real picker element and presses its callbacks. Settings come
 * from real files in a throwaway project: the choice is written and read back.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import type * as React from 'react'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { makeGitProject } from 'src/platform/foreignConfig/__testutils__/gitProject.js'
import { estimateAllTokens } from 'src/platform/foreignConfig/harnesses.js'
import { clearForeignAgentCaches } from 'src/platform/foreignConfig/refresh.js'
import { askHarnessAtStartup, type ShowDialog } from 'src/platform/foreignConfig/startup.js'
import type { HarnessPickerProps } from 'src/platform/foreignConfig/ui/HarnessPicker.js'
import type { Harness } from 'src/platform/import/types.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { parseAgentsFromJson } from 'src/tools/AgentTool/loadAgentsDir.js'

let root: string
let project: string
const savedCwd = getOriginalCwd()
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const localSettings = (): string => join(project, '.claudin', 'settings.local.json')
const cliAgents = parseAgentsFromJson({ helper: { description: 'from --agents', prompt: 'help' } })

function write(relative: string, content: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** A dialog that answers `choice` (null is Esc) and keeps what it was shown. */
function answering(choice: Harness | null): { show: ShowDialog; shown: HarnessPickerProps[] } {
  const shown: HarnessPickerProps[] = []
  const show: ShowDialog = <T,>(render: (done: (result: T) => void) => React.ReactNode) =>
    new Promise<T>(resolve => {
      const element = render(resolve) as React.ReactElement<HarnessPickerProps>
      shown.push(element.props)
      if (choice === null) element.props.onCancel()
      else element.props.onChoose(choice)
    })
  return { show, shown }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'harness-startup-')))
  project = makeGitProject(join(root, 'project'))
  mkdirSync(join(root, 'config'))
  process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
  setOriginalCwd(project)
  resetSettingsCache()
  write('.claude/agents/ca.md', '---\nname: ca\ndescription: claude agent\n---\nprompt\n')
  write('.opencode/agent/oa.md', '---\ndescription: opencode agent\n---\nprompt\n')
})

afterEach(() => {
  clearForeignAgentCaches()
  resetSettingsCache()
  setOriginalCwd(savedCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

describe('askHarnessAtStartup', () => {
  test('a choice is saved, and the agents come back read with it', async () => {
    const { show, shown } = answering('claude')

    const reloaded = await askHarnessAtStartup(show, project, project, cliAgents)

    expect(shown.map(props => props.harnesses.map(h => h.id))).toEqual([['claude', 'opencode']])
    expect(shown[0]!.cancelLabel).toBe('decide later')
    expect(shown[0]!.current).toBeUndefined()
    expect(shown[0]!.allTokens).toBeGreaterThan(0)
    expect(shown[0]!.allTokens).toBe(estimateAllTokens(project, shown[0]!.harnesses))
    expect(JSON.parse(readFileSync(localSettings(), 'utf-8'))).toEqual({ harness: 'claude' })
    const names = reloaded!.agentDefinitions.allAgents.map(agent => agent.agentType)
    expect(names).toContain('ca')
    expect(names).not.toContain('oa')
    expect(names).toContain('helper')
    expect(Array.isArray(reloaded!.commands)).toBe(true)
  })

  test('Esc decides later: nothing saved, nothing reloaded', async () => {
    const { show, shown } = answering(null)
    expect(await askHarnessAtStartup(show, project, project, cliAgents)).toBeNull()
    expect(shown).toHaveLength(1)
    expect(existsSync(localSettings())).toBe(false)
  })

  test('one agent here: no question', async () => {
    rmSync(join(project, '.opencode'), { recursive: true })
    const { show, shown } = answering('claude')
    expect(await askHarnessAtStartup(show, project, project, cliAgents)).toBeNull()
    expect(shown).toEqual([])
  })

  test('a choice already in a settings file: no question', async () => {
    write('.claudin/settings.json', JSON.stringify({ harness: 'all' }))
    resetSettingsCache()
    const { show, shown } = answering('claude')
    expect(await askHarnessAtStartup(show, project, project, cliAgents)).toBeNull()
    expect(shown).toEqual([])
  })

  test('a choice that cannot be saved changes nothing', async () => {
    write('.claudin/settings.local.json', '{ not json')
    const { show } = answering('claude')
    expect(await askHarnessAtStartup(show, project, project, cliAgents)).toBeNull()
    expect(readFileSync(localSettings(), 'utf-8')).toBe('{ not json')
  })

  test('a project that cannot be read starts without the question', async () => {
    const spy = spyOn(settingsModule, 'getInitialSettings').mockImplementation(() => {
      throw new Error('unreadable')
    })
    try {
      const { show, shown } = answering('claude')
      expect(await askHarnessAtStartup(show, project, project, cliAgents)).toBeNull()
      expect(shown).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  test('started in a folder below the root, it still asks, about the whole project', async () => {
    const app = join(project, 'packages', 'app')
    mkdirSync(app, { recursive: true })
    // Listed from the folder, but inside the project: read only if the root is the project's.
    write('packages/app/opencode.json', JSON.stringify({ instructions: ['../../docs/style.md'] }))
    write('docs/style.md', '# Style\n')
    const { show, shown } = answering(null)
    expect(await askHarnessAtStartup(show, app, project, cliAgents)).toBeNull()
    expect(shown.map(props => props.harnesses.map(h => h.id))).toEqual([['claude', 'opencode']])
    expect(shown[0]!.harnesses[1]!.counts.instructions).toBe(1)
  })
})
