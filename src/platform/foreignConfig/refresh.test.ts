/**
 * Re-reading other agents' config after a `harness` change. The project is a
 * fresh git repo (so the walk stops at it) under a config dir of its own, and
 * the setting is read through a spy; nothing else is mocked.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { getUserContext } from 'src/agent/context.js'
import { getMemoryFiles } from 'src/memory/instructions/claudemd.js'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { makeGitProject } from 'src/platform/foreignConfig/__testutils__/gitProject.js'
import { translatedAt } from 'src/platform/foreignConfig/inPlace.js'
import {
  clearForeignAgentCaches,
  refreshForeignAgents,
  reloadStartupSurfaces,
} from 'src/platform/foreignConfig/refresh.js'
import {
  getHooksConfigFromSnapshot,
  resetHooksConfigSnapshot,
  updateHooksConfigSnapshot,
} from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import {
  addSkillDirectories,
  clearDynamicSkills,
  discoverSkillDirsForPaths,
  getDynamicSkills,
} from 'src/skills/loadSkillsDir.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import {
  clearAgentDefinitionsCache,
  getAgentDefinitionsWithOverrides,
  parseAgentsFromJson,
} from 'src/tools/AgentTool/loadAgentsDir.js'

let root: string
let project: string
let settingsSpy: ReturnType<typeof spyOn> | null = null
const savedCwd = getOriginalCwd()
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let unsubscribe: (() => void) | null = null

function write(relative: string, content: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function readHarness(harness: string): void {
  settingsSpy?.mockRestore()
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({ harness } as never)
}

const agentNames = (agents: ReadonlyArray<{ agentType: string }>): string[] =>
  agents.map(agent => agent.agentType)

const cliAgents = parseAgentsFromJson({ helper: { description: 'from --agents', prompt: 'help' } })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'foreign-refresh-')))
  project = makeGitProject(join(root, 'project'))
  mkdirSync(join(root, 'config'))
  process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
  setOriginalCwd(project)
  write('.claude/agents/ca.md', '---\nname: ca\ndescription: claude agent\n---\nprompt\n')
  write('.claude/skills/cs/SKILL.md', '---\ndescription: claude skill\n---\nbody\n')
  write('.opencode/agent/oa.md', '---\ndescription: opencode agent\n---\nprompt\n')
})

afterEach(() => {
  unsubscribe?.()
  unsubscribe = null
  settingsSpy?.mockRestore()
  settingsSpy = null
  clearDynamicSkills()
  clearForeignAgentCaches()
  resetHooksConfigSnapshot()
  setOriginalCwd(savedCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

describe('clearForeignAgentCaches', () => {
  test('drops what the agents\u2019 directories fed: agents, translations, instruction files, the user context', () => {
    readHarness('opencode')
    const agents = getAgentDefinitionsWithOverrides(project)
    const translated = translatedAt(project)
    const memoryFiles = getMemoryFiles()
    const context = getUserContext()
    expect(getAgentDefinitionsWithOverrides(project)).toBe(agents)
    expect(translatedAt(project)).toBe(translated)
    expect(getMemoryFiles()).toBe(memoryFiles)
    expect(getUserContext()).toBe(context)

    clearForeignAgentCaches()

    expect(getAgentDefinitionsWithOverrides(project)).not.toBe(agents)
    expect(translatedAt(project)).not.toBe(translated)
    expect(getMemoryFiles()).not.toBe(memoryFiles)
    expect(getUserContext()).not.toBe(context)
  })

  test('the hooks of the agent now chosen run, and the others\u2019 stop', () => {
    // The managed layer gates every hook; pinned empty, as the hook suites do,
    // so a policy another file left in the process cannot hide these.
    const real = settingsModule.getSettingsForSource
    const policy = spyOn(settingsModule, 'getSettingsForSource').mockImplementation(source =>
      source === 'policySettings' ? null : real(source),
    )
    write('.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo claude' }] }] },
    }))
    try {
      readHarness('opencode')
      updateHooksConfigSnapshot()
      expect(getHooksConfigFromSnapshot()?.Stop).toBeUndefined()

      readHarness('claude')
      clearForeignAgentCaches()

      expect(getHooksConfigFromSnapshot()?.Stop).toHaveLength(1)
    } finally {
      policy.mockRestore()
    }
  })

  test('nested skills found while another agent was read stop loading', async () => {
    readHarness('all')
    write('pkg/.opencode/skills/oc-nested/SKILL.md', '---\ndescription: opencode nested\n---\nbody\n')
    write('pkg/src/a.ts', 'x')
    await addSkillDirectories(
      await discoverSkillDirsForPaths([join(project, 'pkg', 'src', 'a.ts')], project),
    )
    expect(getDynamicSkills().map(skill => skill.name)).toContain('oc-nested')

    readHarness('claude')
    clearForeignAgentCaches()

    expect(getDynamicSkills().map(skill => skill.name)).not.toContain('oc-nested')
  })
})

describe('reloadStartupSurfaces', () => {
  test('reads the commands and agents again, with the session\u2019s --agents added', async () => {
    readHarness('opencode')
    await getAgentDefinitionsWithOverrides(project)
    readHarness('claude')

    const { commands, agentDefinitions } = await reloadStartupSurfaces(project, cliAgents)

    expect(commands.map(command => command.name)).toContain('cs')
    expect(agentNames(agentDefinitions.allAgents)).toContain('ca')
    expect(agentNames(agentDefinitions.allAgents)).not.toContain('oa')
    expect(agentNames(agentDefinitions.allAgents)).toContain('helper')
    expect(agentNames(agentDefinitions.activeAgents)).toContain('helper')
  })
})

describe('refreshForeignAgents', () => {
  test('reloads the skills, watches the new folders, swaps the agents, and keeps the --agents ones', async () => {
    readHarness('opencode')
    const before = await getAgentDefinitionsWithOverrides(project)
    expect(agentNames(before.allAgents)).toContain('oa')
    let emits = 0
    unsubscribe = skillChangeDetector.subscribe(() => {
      emits += 1
    })
    const rewatch = spyOn(skillChangeDetector, 'rewatch')
    let state: AppState = {
      ...getDefaultAppState(),
      agentDefinitions: {
        allAgents: [...before.allAgents, ...cliAgents],
        activeAgents: [...before.activeAgents, ...cliAgents],
      },
    }

    readHarness('claude')
    try {
      await refreshForeignAgents(updater => {
        state = updater(state)
      })
      expect(rewatch).toHaveBeenCalledTimes(1)
    } finally {
      rewatch.mockRestore()
    }

    expect(emits).toBe(1)
    const names = agentNames(state.agentDefinitions.allAgents)
    expect(names).toContain('ca')
    expect(names).not.toContain('oa')
    expect(names.filter(name => name === 'helper')).toEqual(['helper'])
    clearAgentDefinitionsCache()
  })
})
