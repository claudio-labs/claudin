import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import * as os from 'os'
import { dirname, join } from 'path'

import {
  clearForeignConfigCaches,
  foreignInstructionFiles,
  foreignSkillSourceDirsAt,
  getChosenHarness,
  getEnabledForeignAgents,
  getHarness,
  isProjectDir,
  translatedAt,
  verbatimDirsAt,
} from 'src/platform/foreignConfig/inPlace.js'
import * as settingsModule from 'src/platform/settings/settings.js'

const root = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'in-place-')))

function write(relative: string, content: string): string {
  const path = join(root, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

write('.claude/rules/a.md', 'a\n')
write('.claude/skills/s/SKILL.md', '---\ndescription: s\n---\nbody\n')
write('.opencode/skills/o/SKILL.md', '---\ndescription: o\n---\nbody\n')
write('.agents/skills/g/SKILL.md', '---\ndescription: g\n---\nbody\n')
write('.codex/skills/c/SKILL.md', '---\ndescription: c\n---\nbody\n')
// A file where a directory is expected is not a surface.
write('.qwen/skills', 'not a directory\n')
write('.cursor/rules/r.mdc', '---\nalwaysApply: true\n---\nalways\n')
write('.cursor/rules/manual.mdc', 'no frontmatter, so Manual\n')
write('.opencode/commands/oc.md', '---\ndescription: oc\n---\nrun\n')

let settingsSpy: ReturnType<typeof spyOn> | null = null

function setHarness(value: unknown): void {
  settingsSpy?.mockRestore()
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (value === undefined ? {} : { harness: value }) as never,
  )
}

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  clearForeignConfigCaches()
})

// Every test reads the setting through this spy, never the developer's file.
beforeEach(() => setHarness(undefined))

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('getEnabledForeignAgents', () => {
  const every = ['claude', 'openclaude', 'codex', 'gemini', 'qwen', 'opencode', 'kimi', 'cursor'] as const

  test('no setting enables every agent, in registry order', () => {
    setHarness(undefined)
    expect(getEnabledForeignAgents()).toEqual([...every])
  })

  test('"all" enables every agent, in registry order', () => {
    setHarness('all')
    expect(getEnabledForeignAgents()).toEqual([...every])
  })

  test('one agent enables only it', () => {
    setHarness('cursor')
    expect(getEnabledForeignAgents()).toEqual(['cursor'])
  })

  test('"none" enables none', () => {
    setHarness('none')
    expect(getEnabledForeignAgents()).toEqual([])
  })
})

describe('getHarness and getChosenHarness', () => {
  test('no setting is no choice', () => {
    setHarness(undefined)
    expect(getHarness()).toBeUndefined()
    expect(getChosenHarness()).toBeUndefined()
  })

  test('only one agent is a chosen harness', () => {
    setHarness('gemini')
    expect(getHarness()).toBe('gemini')
    expect(getChosenHarness()).toBe('gemini')
  })

  test('"all" and "none" are a setting but no chosen harness', () => {
    for (const value of ['all', 'none'] as const) {
      setHarness(value)
      expect(getHarness()).toBe(value)
      expect(getChosenHarness()).toBeUndefined()
    }
  })
})

describe('verbatimDirsAt', () => {
  test('lists only the directories that exist: the neutral ones, then by agent in registry order', () => {
    expect(verbatimDirsAt(root, 'skills', ['claude', 'codex', 'qwen', 'opencode'])).toEqual([
      { path: join(root, '.agents/skills'), origin: 'agents' },
      { path: join(root, '.claude/skills'), origin: 'claude' },
      { path: join(root, '.codex/skills'), origin: 'codex' },
      { path: join(root, '.opencode/skills'), origin: 'opencode' },
    ])
  })

  test('skips a disabled agent, never the neutral directory', () => {
    expect(verbatimDirsAt(root, 'skills', ['codex'])).toEqual([
      { path: join(root, '.agents/skills'), origin: 'agents' },
      { path: join(root, '.codex/skills'), origin: 'codex' },
    ])
    expect(verbatimDirsAt(root, 'skills', [])).toEqual([
      { path: join(root, '.agents/skills'), origin: 'agents' },
    ])
  })

  test('reads the setting when no list is passed', () => {
    setHarness('claude')
    expect(verbatimDirsAt(root, 'rules')).toEqual([
      { path: join(root, '.claude/rules'), origin: 'claude' },
    ])
  })
})

describe('translatedAt', () => {
  test('returns the translated rules, skills and commands of the enabled agents, with the notes', () => {
    const { items, warnings } = translatedAt(root, ['opencode', 'cursor'])
    expect(items.map(item => [item.agent, item.kind, item.name])).toEqual([
      ['opencode', 'command', 'oc'],
      ['cursor', 'skill', 'manual'],
      ['cursor', 'rule', 'r'],
    ])
    expect(warnings.some(w => w.includes('manual.mdc'))).toBe(true)
  })

  test('nothing enabled translates nothing', () => {
    expect(translatedAt(root, [])).toEqual({ items: [], warnings: [] })
  })

  test('is memoized per directory until the cache is cleared', () => {
    const first = translatedAt(root, ['cursor'])
    expect(translatedAt(root, ['cursor'])).toBe(first)
    clearForeignConfigCaches()
    expect(translatedAt(root, ['cursor'])).not.toBe(first)
  })

  test('reads the setting when no list is passed', () => {
    setHarness('opencode')
    expect(translatedAt(root).items.map(item => item.name)).toEqual(['oc'])
  })
})

describe('foreignInstructionFiles', () => {
  test('without a chosen harness they trail ours, existing or not, in registry order', () => {
    expect(foreignInstructionFiles(root, ['claude', 'gemini', 'qwen', 'cursor'])).toEqual({
      leading: [],
      trailing: [
        join(root, 'CLAUDE.md'),
        join(root, '.claude/CLAUDE.md'),
        join(root, 'GEMINI.md'),
        join(root, 'QWEN.md'),
      ],
    })
  })

  test('the chosen harness\u2019s lead, the others still trail', () => {
    setHarness('gemini')
    expect(foreignInstructionFiles(root, ['claude', 'gemini'])).toEqual({
      leading: [join(root, 'GEMINI.md')],
      trailing: [join(root, 'CLAUDE.md'), join(root, '.claude/CLAUDE.md')],
    })
    expect(foreignInstructionFiles(root)).toEqual({
      leading: [join(root, 'GEMINI.md')],
      trailing: [],
    })
  })

  test('"all" chooses none of them to lead', () => {
    setHarness('all')
    expect(foreignInstructionFiles(root).leading).toEqual([])
  })

  test('reads the setting when no list is passed', () => {
    setHarness('none')
    expect(foreignInstructionFiles(root)).toEqual({ leading: [], trailing: [] })
  })
})

describe('the home directory', () => {
  test('is not a project directory, and neither is anything above it', () => {
    const home = os.homedir()
    expect(isProjectDir(home)).toBe(false)
    expect(isProjectDir(dirname(home))).toBe(false)
    expect(isProjectDir(join(home, 'code', 'repo'))).toBe(true)
    expect(isProjectDir(root)).toBe(true)
  })

  test('holds no foreign project config, whatever is in it', () => {
    const spy = spyOn(os, 'homedir').mockReturnValue(root)
    try {
      expect(verbatimDirsAt(root, 'skills', ['claude'])).toEqual([])
      expect(translatedAt(root, ['cursor']).items).toEqual([])
      expect(foreignInstructionFiles(root, ['claude'])).toEqual({ leading: [], trailing: [] })
      expect(foreignSkillSourceDirsAt(root, ['claude'])).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})

describe('foreignSkillSourceDirsAt', () => {
  test('lists the skill and command directories, read in place or translated', () => {
    expect(foreignSkillSourceDirsAt(root, ['claude', 'opencode', 'gemini'])).toEqual([
      join(root, '.agents/skills'),
      join(root, '.claude/skills'),
      join(root, '.opencode/skills'),
      join(root, '.opencode/commands'),
    ])
  })

  test('reads the setting when no list is passed', () => {
    setHarness('none')
    expect(foreignSkillSourceDirsAt(root)).toEqual([join(root, '.agents/skills')])
  })

  test('a file where a directory is expected is not listed', () => {
    const bare = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'foreign-bare-')))
    try {
      mkdirSync(join(bare, '.claude'))
      writeFileSync(join(bare, '.claude', 'skills'), 'not a directory\n')
      expect(foreignSkillSourceDirsAt(bare, ['claude'])).toEqual([])
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })
})
