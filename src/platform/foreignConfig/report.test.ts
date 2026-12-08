import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { clearForeignConfigCaches } from 'src/platform/foreignConfig/inPlace.js'
import { describeForeignProjectConfig } from 'src/platform/foreignConfig/report.js'
import * as settingsModule from 'src/platform/settings/settings.js'

const roots: string[] = []
let project: string
let settingsSpy: ReturnType<typeof spyOn> | null = null

function write(relative: string, content: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function readForeignAgents(foreignAgents?: string[]): void {
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (foreignAgents === undefined ? {} : { foreignAgents }) as never,
  )
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'foreign-report-')))
  roots.push(project)
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  clearForeignConfigCaches()
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('describeForeignProjectConfig', () => {
  test('a project with nothing from another agent has nothing to report', async () => {
    readForeignAgents()
    write('.claudin/skills/ours/SKILL.md', '---\ndescription: ours\n---\nbody\n')
    expect(await describeForeignProjectConfig(project)).toBeNull()
  })

  test('lists, per agent, what loads in place and how', async () => {
    readForeignAgents()
    write('.claude/rules/r.md', '# r\n')
    write('.claude/skills/s/SKILL.md', '---\ndescription: s\n---\nbody\n')
    write('.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo' }] }] },
    }))
    write('.claude/CLAUDE.md', '# dot claude\n')
    write('.cursor/rules/a.mdc', '---\nalwaysApply: true\n---\na\n')
    write('.cursor/rules/b.mdc', '---\ndescription: b\n---\nb\n')
    write('GEMINI.md', '# gemini\n')
    write('AGENTS.md', '# agents\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('## Other agents\u2019 config in this project')
    expect(report).toContain('now: every agent')
    expect(report).toContain(
      [
        '- Claude Code',
        '  - rules: .claude/rules/ — read in place',
        '  - skills: .claude/skills/ — read in place',
        '  - instructions: .claude/CLAUDE.md — not loaded: AGENTS.md takes precedence',
        '  - hooks: .claude/settings.json — run in place',
      ].join('\n'),
    )
    expect(report).toContain(
      [
        '- Gemini CLI',
        '  - instructions: GEMINI.md — not loaded: AGENTS.md takes precedence',
      ].join('\n'),
    )
    expect(report).toContain(
      [
        '- Cursor',
        '  - 1 rule from .cursor/rules — read in place, translated',
        '  - 1 skill from .cursor/rules — read in place, translated',
      ].join('\n'),
    )
  })

  test('an agent left out of foreignAgents is named as not read', async () => {
    readForeignAgents(['cursor'])
    write('.claude/skills/s/SKILL.md', '---\ndescription: s\n---\nbody\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('now: cursor')
    expect(report).toContain('skills: .claude/skills/ — not read: left out of foreignAgents')
  })

  test('names links, copies and diverged copies of skills and rules', async () => {
    readForeignAgents()
    write('.claudin/skills/base/SKILL.md', '---\ndescription: base\n---\nbase\n')
    mkdirSync(join(project, '.claude', 'skills'), { recursive: true })
    symlinkSync('../../.claudin/skills/base', join(project, '.claude', 'skills', 'base'))
    write('.claudin/rules/testing.md', '# run bun test\n')
    write('.claude/rules/tests.md', '# run bun test\n')
    write('.claudin/skills/dup/SKILL.md', '---\ndescription: ours\n---\nours\n')
    write('.opencode/skills/dup/SKILL.md', '---\ndescription: theirs\n---\ntheirs\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('Kept for several agents:')
    expect(report).toContain(
      '- .claude/skills/base links to .claudin/skills/base: loaded once, as the original',
    )
    expect(report).toContain(
      '- .claude/rules/tests.md has the same bytes as .claudin/rules/testing.md: loaded once; it could become a link',
    )
    expect(report).toContain(
      '- .opencode/skills/dup and .claudin/skills/dup share a name but differ: .claudin/skills/dup wins',
    )
  })

  test('opencode instructions: the loaded ones and the skipped ones, with why', async () => {
    readForeignAgents(['opencode'])
    write('docs/style.md', '# style\n')
    write('opencode.json', JSON.stringify({
      instructions: ['docs/style.md', 'https://example.invalid/x.md'],
    }))

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('  - instructions: docs/style.md (listed in opencode\'s config) — loaded')
    expect(report).toContain(
      '  - instructions: https://example.invalid/x.md (opencode.json) — not read: a URL',
    )
  })

  test('opencode instructions of an agent left out are named as not read', async () => {
    readForeignAgents([])
    write('docs/style.md', '# style\n')
    write('opencode.json', JSON.stringify({ instructions: ['docs/style.md'] }))

    expect(await describeForeignProjectConfig(project)).toContain(
      'instructions: docs/style.md (listed in opencode\'s config) — not read: left out of foreignAgents',
    )
  })

  test('says what only /import can copy', async () => {
    readForeignAgents()
    write('.cursor/mcp.json', JSON.stringify({ mcpServers: { db: { command: 'db' } } }))
    write('.claude/settings.json', JSON.stringify({ model: 'opus', theme: 'dark' }))

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('Not read in place — `/import` can copy them:')
    expect(report).toContain('- Claude Code: 2 settings')
    expect(report).toContain('- Cursor: 1 MCP server')
  })

  test('an instruction file that wins the chain is reported as loaded', async () => {
    readForeignAgents(['qwen'])
    write('QWEN.md', '# qwen\n')

    expect(await describeForeignProjectConfig(project)).toContain(
      '- Qwen Code\n  - instructions: QWEN.md — loaded',
    )
  })
})
