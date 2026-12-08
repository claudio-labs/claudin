import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import {
  clearForeignConfigCaches,
  foreignInstructionFiles,
  foreignSkillSourceDirsAt,
  getEnabledForeignAgents,
  translatedAt,
  verbatimDirsAt,
} from 'src/platform/foreignConfig/inPlace.js'
import * as settingsModule from 'src/platform/settings/settings.js'

const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'in-place-')))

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

function setForeignAgents(value: unknown): void {
  settingsSpy?.mockRestore()
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (value === undefined ? {} : { foreignAgents: value }) as never,
  )
}

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  clearForeignConfigCaches()
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('getEnabledForeignAgents', () => {
  test('no setting enables every agent, in registry order', () => {
    setForeignAgents(undefined)
    expect(getEnabledForeignAgents()).toEqual([
      'claude',
      'openclaude',
      'codex',
      'gemini',
      'qwen',
      'opencode',
      'kimi',
      'cursor',
    ])
  })

  test('a list keeps registry order whatever order it was written in', () => {
    setForeignAgents(['cursor', 'claude'])
    expect(getEnabledForeignAgents()).toEqual(['claude', 'cursor'])
  })

  test('an empty list enables none', () => {
    setForeignAgents([])
    expect(getEnabledForeignAgents()).toEqual([])
  })
})

describe('verbatimDirsAt', () => {
  test('lists only the directories that exist, tagged by agent, in registry order', () => {
    expect(verbatimDirsAt(root, 'skills', ['claude', 'codex', 'qwen', 'opencode'])).toEqual([
      { path: join(root, '.claude/skills'), origin: 'claude' },
      { path: join(root, '.codex/skills'), origin: 'codex' },
      { path: join(root, '.opencode/skills'), origin: 'opencode' },
      { path: join(root, '.agents/skills'), origin: 'opencode' },
    ])
  })

  test('skips a disabled agent', () => {
    expect(verbatimDirsAt(root, 'skills', ['codex'])).toEqual([
      { path: join(root, '.codex/skills'), origin: 'codex' },
    ])
  })

  test('reads the setting when no list is passed', () => {
    setForeignAgents(['claude'])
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
    setForeignAgents(['opencode'])
    expect(translatedAt(root).items.map(item => item.name)).toEqual(['oc'])
  })
})

describe('foreignInstructionFiles', () => {
  test('lists the enabled agents\u2019 own instruction files, existing or not', () => {
    expect(foreignInstructionFiles(root, ['claude', 'gemini', 'qwen', 'cursor'])).toEqual([
      join(root, '.claude/CLAUDE.md'),
      join(root, 'GEMINI.md'),
      join(root, 'QWEN.md'),
    ])
  })

  test('reads the setting when no list is passed', () => {
    setForeignAgents([])
    expect(foreignInstructionFiles(root)).toEqual([])
  })
})

describe('foreignSkillSourceDirsAt', () => {
  test('lists the skill and command directories, read in place or translated', () => {
    expect(foreignSkillSourceDirsAt(root, ['claude', 'opencode', 'gemini'])).toEqual([
      join(root, '.claude/skills'),
      join(root, '.opencode/skills'),
      join(root, '.agents/skills'),
      join(root, '.opencode/commands'),
    ])
  })

  test('reads the setting when no list is passed', () => {
    setForeignAgents([])
    expect(foreignSkillSourceDirsAt(root)).toEqual([])
  })
})
