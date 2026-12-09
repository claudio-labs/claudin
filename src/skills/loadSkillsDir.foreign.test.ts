/**
 * Other agents' skills, commands and subagents, read in place.
 *
 * The project is a fresh git repo (so the walk stops at it) under a config
 * dir of its own (so the developer's skills stay out), and the setting that
 * picks the agents is read through a spy. Nothing else is mocked.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import {
  getAdditionalDirectoriesForClaudeMd,
  setAdditionalDirectoriesForClaudeMd,
} from 'src/platform/bootstrap/state.js'
import {
  claudeCodeVars,
  isClaudeHook,
} from 'src/platform/foreignConfig/claudeVars.js'
import { loadMarkdownFilesForSubdir } from 'src/memory/instructions/markdownConfigLoader.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
} from 'src/platform/settings/settingsCache.js'
import type { Command } from 'src/shared/types/command.js'
import {
  addSkillDirectories,
  clearDynamicSkills,
  clearSkillCaches,
  discoverSkillDirsForPaths,
  getDynamicSkills,
  getSkillDirCommands,
} from 'src/skills/loadSkillsDir.js'
import {
  clearAgentDefinitionsCache,
  getAgentDefinitionsWithOverrides,
} from 'src/tools/AgentTool/loadAgentsDir.js'

let root: string
let project: string
let previousConfigDir: string | undefined
let settingsSpy: ReturnType<typeof spyOn> | null = null

// Claude Code's spellings, through the one file allowed to hold them.
const SKILL_DIR = `\${${claudeCodeVars.skillDir}}`
const SESSION_ID = `\${${claudeCodeVars.sessionId}}`

function write(relative: string, content: string): string {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

function skill(relativeDir: string, description: string, body = '# body\n'): string {
  return write(join(relativeDir, 'SKILL.md'), `---\ndescription: ${description}\n---\n${body}`)
}

function link(relative: string, target: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)
}

function readHarness(harness?: string): void {
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (harness === undefined ? {} : { harness }) as never,
  )
}

async function projectSkills(): Promise<Command[]> {
  clearSkillCaches()
  return (await getSkillDirCommands(project)).filter(
    c => c.type === 'prompt' && c.source === 'projectSettings',
  )
}

function summary(commands: Command[]): Array<[string, string | undefined]> {
  return commands
    .map(c => [c.name, c.type === 'prompt' ? c.foreignAgent : undefined] as [string, string | undefined])
    .sort((a, b) => a[0].localeCompare(b[0]))
}

async function prompt(command: Command): Promise<string> {
  if (command.type !== 'prompt') throw new Error('not a prompt command')
  const [block] = await command.getPromptForCommand('', {
    getAppState: () => ({ toolPermissionContext: { alwaysAllowRules: {} } }),
  } as never)
  return block && 'text' in block ? block.text : ''
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'foreign-skills-')))
  project = join(root, 'project')
  mkdirSync(project)
  Bun.spawnSync(['git', 'init', '-q', project])
  mkdirSync(join(root, 'config'))
  previousConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  if (previousConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = previousConfigDir
  clearSkillCaches()
  clearDynamicSkills()
  clearAgentDefinitionsCache()
  rmSync(root, { recursive: true, force: true })
})

describe('skills', () => {
  test('every agent\u2019s skill folder loads, tagged with the agent', async () => {
    readHarness()
    skill('.claudin/skills/ours', 'ours')
    skill('.claude/skills/cc', 'cc')
    skill('.opencode/skills/oc', 'oc')
    skill('.agents/skills/ag', 'ag')
    skill('.codex/skills/cx', 'cx')
    skill('.qwen/skills/qw', 'qw')

    expect(summary(await projectSkills())).toEqual([
      ['ag', 'agents'],
      ['cc', 'claude'],
      ['cx', 'codex'],
      ['oc', 'opencode'],
      ['ours', undefined],
      ['qw', 'qwen'],
    ])
  })

  test('a Claude Code skill gets its variables and hooks back', async () => {
    readHarness('claude')
    const file = write(
      '.claude/skills/hello/SKILL.md',
      `---\ndescription: hello\nhooks:\n  PostToolUse:\n    - hooks:\n        - type: command\n          command: echo done\n---\nRun ${SKILL_DIR}/run.sh\n`,
    )

    const [hello] = await projectSkills()

    expect(await prompt(hello!)).toContain(`Run ${dirname(file)}/run.sh`)
    const hook = hello!.type === 'prompt' ? hello!.hooks?.PostToolUse?.[0]?.hooks[0] : undefined
    expect(hook && isClaudeHook(hook)).toBe(true)
  })

  test('an opencode skill keeps its text as written', async () => {
    readHarness('opencode')
    skill('.opencode/skills/oc', 'oc', `Keep ${SKILL_DIR} literal\n`)

    const [oc] = await projectSkills()

    expect(await prompt(oc!)).toContain(`Keep ${SKILL_DIR} literal`)
  })

  test('ours shadows a diverged copy of the same name', async () => {
    readHarness('claude')
    skill('.claudin/skills/dup', 'ours')
    skill('.claude/skills/dup', 'theirs, diverged')

    const skills = await projectSkills()

    expect(summary(skills)).toEqual([['dup', undefined]])
    expect(skills[0]!.description).toBe('ours')
  })

  test('an identical copy under another name loads once', async () => {
    readHarness('opencode')
    skill('.opencode/skills/oc', 'same')
    skill('.opencode/skills/oc2', 'same')
    skill('.agents/skills/ag', 'same')

    expect(summary(await projectSkills())).toEqual([['ag', 'agents']])
  })

  test('our link to Claude Code\u2019s skill loads the original, as Claude Code\u2019s', async () => {
    readHarness('claude')
    skill('.claude/skills/hello', 'hello')
    link('.claudin/skills/linked', '../../.claude/skills/hello')

    expect(summary(await projectSkills())).toEqual([['hello', 'claude']])
  })

  test('Claude Code\u2019s link to our skill loads ours once', async () => {
    readHarness('claude')
    skill('.claudin/skills/base', 'base')
    link('.claude/skills/base', '../../.claudin/skills/base')

    expect(summary(await projectSkills())).toEqual([['base', undefined]])
  })

  test('a skills folder linked to ours loads every skill once', async () => {
    readHarness('claude')
    skill('.claudin/skills/a', 'a')
    skill('.claudin/skills/b', 'b')
    mkdirSync(join(project, '.claude'))
    link('.claude/skills', '../.claudin/skills')

    expect(summary(await projectSkills())).toEqual([
      ['a', undefined],
      ['b', undefined],
    ])
  })

  test('an --add-dir directory contributes its foreign skill folders too', async () => {
    readHarness('claude')
    const extra = join(root, 'extra')
    mkdirSync(join(extra, '.claude', 'skills', 'added'), { recursive: true })
    writeFileSync(
      join(extra, '.claude', 'skills', 'added', 'SKILL.md'),
      '---\ndescription: added\n---\nbody\n',
    )
    const previous = getAdditionalDirectoriesForClaudeMd()
    setAdditionalDirectoriesForClaudeMd([extra])
    try {
      expect(summary(await projectSkills())).toEqual([['added', 'claude']])
    } finally {
      setAdditionalDirectoriesForClaudeMd(previous)
    }
  })

  test('nothing of another agent loads with harness: none, the neutral folder does', async () => {
    readHarness('none')
    skill('.claudin/skills/ours', 'ours')
    skill('.claude/skills/cc', 'cc')
    skill('.agents/skills/ag', 'ag')

    expect(summary(await projectSkills())).toEqual([
      ['ag', 'agents'],
      ['ours', undefined],
    ])
  })

  test('the neutral folder loads whatever the harness', async () => {
    readHarness('claude')
    skill('.agents/skills/ag', 'ag')
    skill('.opencode/skills/oc', 'oc')

    expect(summary(await projectSkills())).toEqual([['ag', 'agents']])
  })

  test('ours shadows the neutral folder, which shadows an agent', async () => {
    readHarness()
    skill('.claudin/skills/dup', 'ours')
    skill('.agents/skills/dup', 'neutral, diverged')
    skill('.agents/skills/two', 'neutral two')
    skill('.claude/skills/two', 'claude two, diverged')

    const skills = await projectSkills()

    expect(summary(skills)).toEqual([
      ['dup', undefined],
      ['two', 'agents'],
    ])
  })

  test('a nested folder is discovered when a file under it is touched', async () => {
    readHarness('claude')
    write('pkg/x.ts', 'export {}\n')
    skill('pkg/.claude/skills/nested', 'nested')

    const dirs = await discoverSkillDirsForPaths([join(project, 'pkg', 'x.ts')], project)
    expect(dirs).toEqual([join(project, 'pkg', '.claude', 'skills')])
    await addSkillDirectories(dirs)

    const nested = getDynamicSkills().find(s => s.name === 'nested')
    expect(nested?.type === 'prompt' && nested.foreignAgent).toBe('claude')
  })

  test('a nested folder of ours shadows another agent\u2019s skill of the same name', async () => {
    readHarness('claude')
    write('pkg/x.ts', 'export {}\n')
    skill('pkg/.claudin/skills/n', 'ours')
    skill('pkg/.claude/skills/n', 'theirs')

    await addSkillDirectories(
      await discoverSkillDirsForPaths([join(project, 'pkg', 'x.ts')], project),
    )

    // A dynamic skill's description is prefixed with the directory it is for.
    const offered = getDynamicSkills().filter(s => s.name.endsWith('n'))
    expect(offered).toHaveLength(1)
    expect(offered[0]!.description).toEndWith(' ours')
  })
})

describe('Cursor rules that are skills in our terms', () => {
  test('an Agent Requested rule is a skill the model may load; a Manual one only the user', async () => {
    readHarness('cursor')
    write('.cursor/rules/review.mdc', '---\ndescription: Use when reviewing\n---\nCheck the tests.\n')
    write('.cursor/rules/release.mdc', 'Cut a release.\n')
    write('.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\nA rule, not a skill.\n')

    const skills = await projectSkills()

    expect(summary(skills)).toEqual([
      ['release', 'cursor'],
      ['review', 'cursor'],
    ])
    const review = skills.find(s => s.name === 'review')!
    const release = skills.find(s => s.name === 'release')!
    expect(review.description).toBe('Use when reviewing')
    expect(review.type === 'prompt' && review.disableModelInvocation).toBe(false)
    expect(release.type === 'prompt' && release.disableModelInvocation).toBe(true)
    expect(await prompt(review)).toContain('Check the tests.')
  })

  test('our skill of the same name shadows it', async () => {
    readHarness('cursor')
    skill('.claudin/skills/review', 'ours')
    write('.cursor/rules/review.mdc', '---\ndescription: theirs\n---\nTheirs.\n')

    const skills = await projectSkills()

    expect(summary(skills)).toEqual([['review', undefined]])
  })
})

describe('commands', () => {
  test('Claude Code commands load as they are; opencode and Gemini ones translated', async () => {
    readHarness()
    write('.claude/commands/cc.md', `---\ndescription: cc\n---\nRun for ${SESSION_ID}\n`)
    write('.opencode/command/oc-cmd.md', '---\ndescription: oc\n---\nopencode $ARGUMENTS\n')
    write('.gemini/commands/g.toml', 'description = "g"\nprompt = "gemini {{args}}"\n')

    const commands = await projectSkills()

    expect(summary(commands)).toEqual([
      ['cc', 'claude'],
      ['g', 'gemini'],
      ['oc-cmd', 'opencode'],
    ])
    const cc = commands.find(c => c.name === 'cc')!
    expect(await prompt(cc)).not.toContain(claudeCodeVars.sessionId)
  })

  test('our command shadows a translated one of the same name at the same level', async () => {
    readHarness('gemini')
    write('.claudin/commands/g.md', '---\ndescription: ours\n---\nours\n')
    write('.gemini/commands/g.toml', 'description = "theirs"\nprompt = "theirs"\n')

    const commands = await projectSkills()

    expect(summary(commands)).toEqual([['g', undefined]])
    expect(commands[0]!.description).toBe('ours')
  })

  test('our command shadows a Claude Code one of the same name', async () => {
    readHarness('claude')
    write('.claudin/commands/review.md', '---\ndescription: ours\n---\nours\n')
    write('.claude/commands/review.md', '---\ndescription: theirs\n---\ntheirs\n')

    expect(summary(await projectSkills())).toEqual([['review', undefined]])
  })
})

describe('subagents', () => {
  async function activeProjectAgents(): Promise<Array<[string, string]>> {
    clearAgentDefinitionsCache()
    const { activeAgents } = await getAgentDefinitionsWithOverrides(project)
    return activeAgents
      .filter(a => a.source === 'projectSettings')
      .map(a => [a.agentType, a.whenToUse] as [string, string])
      .sort((a, b) => a[0].localeCompare(b[0]))
  }

  test('Claude Code agents load as they are; opencode and Qwen ones translated', async () => {
    readHarness()
    write('.claude/agents/rev.md', '---\nname: rev\ndescription: cc reviewer\n---\nReview.\n')
    write('.opencode/agents/oa.md', '---\ndescription: opencode agent\n---\nBody.\n')
    write('.qwen/agents/qa.md', '---\nname: qa\ndescription: qwen agent\n---\nBody.\n')

    expect(await activeProjectAgents()).toEqual([
      ['oa', 'opencode agent'],
      ['qa', 'qwen agent'],
      ['rev', 'cc reviewer'],
    ])
  })

  test('ours shadows another agent\u2019s agent of the same name, file or translated', async () => {
    readHarness()
    write('.claudin/agents/rev.md', '---\nname: rev\ndescription: ours\n---\nOurs.\n')
    write('.claude/agents/rev.md', '---\nname: rev\ndescription: theirs\n---\nTheirs.\n')
    write('.claudin/agents/oa.md', '---\nname: oa\ndescription: ours too\n---\nOurs.\n')
    write('.opencode/agents/oa.md', '---\ndescription: theirs too\n---\nTheirs.\n')

    expect(await activeProjectAgents()).toEqual([
      ['oa', 'ours too'],
      ['rev', 'ours'],
    ])
  })

  test('between two translated agents of one name, the agent listed first in the registry wins', async () => {
    readHarness()
    write('.opencode/agents/x.md', '---\ndescription: from opencode\n---\nBody.\n')
    write('.qwen/agents/x.md', '---\nname: x\ndescription: from qwen\n---\nBody.\n')

    expect(await activeProjectAgents()).toEqual([['x', 'from qwen']])
  })

  test('a Claude Code agent\u2019s hooks are marked for Claude Code\u2019s project-dir variable', async () => {
    readHarness('claude')
    write(
      '.claude/agents/h.md',
      '---\nname: h\ndescription: hooked\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: echo stop\n---\nBody.\n',
    )

    clearAgentDefinitionsCache()
    const { activeAgents } = await getAgentDefinitionsWithOverrides(project)
    const hook = activeAgents.find(a => a.agentType === 'h')?.hooks?.Stop?.[0]?.hooks[0]
    expect(hook && isClaudeHook(hook)).toBe(true)
  })

  test('ours shadows by the agent\u2019s name, not its file name', async () => {
    readHarness()
    write('.claudin/agents/ours.md', '---\nname: rev\ndescription: ours\n---\nOurs.\n')
    write('.claude/agents/theirs.md', '---\nname: rev\ndescription: theirs\n---\nTheirs.\n')

    expect(await activeProjectAgents()).toEqual([['rev', 'ours']])
  })

  test('a foreign agent at another level is not shadowed by ours', async () => {
    readHarness()
    write('.claudin/agents/rev.md', '---\nname: rev\ndescription: ours\n---\nOurs.\n')
    write('sub/.claude/agents/rev.md', '---\nname: rev\ndescription: theirs\n---\nTheirs.\n')

    loadMarkdownFilesForSubdir.cache?.clear?.()
    const files = await loadMarkdownFilesForSubdir('agents', join(project, 'sub'))
    expect(files.map(f => f.content.trim()).sort()).toEqual(['Ours.', 'Theirs.'])
  })

  test('strictPluginOnlyCustomization drops translated agents as it drops ours', async () => {
    readHarness()
    write('.opencode/agents/oa.md', '---\ndescription: opencode agent\n---\nBody.\n')
    setCachedSettingsForSource('policySettings', { strictPluginOnlyCustomization: ['agents'] })
    try {
      expect(await activeProjectAgents()).toEqual([])
    } finally {
      resetSettingsCache()
    }
  })
})
