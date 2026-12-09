import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { makeGitProject } from 'src/platform/foreignConfig/__testutils__/gitProject.js'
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

function readHarness(harness?: string): void {
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (harness === undefined ? {} : { harness }) as never,
  )
}

beforeEach(() => {
  project = makeGitProject(realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'foreign-report-'))))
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
    readHarness()
    write('.claudin/skills/ours/SKILL.md', '---\ndescription: ours\n---\nbody\n')
    expect(await describeForeignProjectConfig(project)).toBeNull()
  })

  test('lists, per agent, what loads in place and how', async () => {
    readHarness()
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
    expect(report).toContain('now: not chosen, so every agent')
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

  test('an agent another harness leaves out is named as not read', async () => {
    readHarness('cursor')
    write('.claude/skills/s/SKILL.md', '---\ndescription: s\n---\nbody\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('now: Cursor')
    expect(report).toContain('skills: .claude/skills/ — not read: harness is "cursor"')
  })

  test('names links, copies and diverged copies of skills and rules', async () => {
    readHarness()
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
    readHarness('opencode')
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
    readHarness('none')
    write('docs/style.md', '# style\n')
    write('opencode.json', JSON.stringify({ instructions: ['docs/style.md'] }))

    expect(await describeForeignProjectConfig(project)).toContain(
      'instructions: docs/style.md (listed in opencode\'s config) — not read: harness is "none"',
    )
  })

  test('says nothing about /import: project config is not its business any more', async () => {
    readHarness()
    write('.cursor/mcp.json', JSON.stringify({ mcpServers: { db: { command: 'db' } } }))
    write('.claude/settings.json', JSON.stringify({ model: 'opus', theme: 'dark' }))
    write('.claude/rules/r.md', '# r\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).not.toContain('/import')
  })

  test('a project whose only config is not read in place has nothing to report', async () => {
    readHarness()
    write('.cursor/mcp.json', JSON.stringify({ mcpServers: { db: { command: 'db' } } }))
    expect(await describeForeignProjectConfig(project)).toBeNull()
  })

  test('the vendor-neutral folder has a section of its own', async () => {
    readHarness('none')
    write('.agents/skills/n/SKILL.md', '---\ndescription: n\n---\nbody\n')

    expect(await describeForeignProjectConfig(project)).toContain(
      '- Vendor-neutral\n  - skills: .agents/skills/ — read in place, whatever the harness',
    )
  })

  test('a copy in the vendor-neutral folder is named with the rest', async () => {
    readHarness()
    write('.claude/skills/s/SKILL.md', '---\ndescription: s\n---\nbody\n')
    write('.agents/skills/s/SKILL.md', '---\ndescription: s\n---\nbody\n')

    expect(await describeForeignProjectConfig(project)).toContain(
      '- .claude/skills/s has the same bytes as .agents/skills/s: loaded once; it could become a link',
    )
  })

  test('an instruction file that wins the chain is reported as loaded', async () => {
    readHarness('qwen')
    write('QWEN.md', '# qwen\n')

    expect(await describeForeignProjectConfig(project)).toContain(
      '- Qwen Code\n  - instructions: QWEN.md — loaded',
    )
  })

  test('with a harness whose file loads instead of AGENTS.md, Phase 4 is told to edit it', async () => {
    readHarness('claude')
    write('AGENTS.md', '# agents\n')
    write('CLAUDE.md', '# claude\n')
    write('.claude/rules/r.md', '# r\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('now: Claude Code')
    expect(report).toContain(
      'The root instruction file Claudin loads here is `CLAUDE.md`: Phase 4 updates it in place instead of writing AGENTS.md, which would not load while the harness is Claude Code.',
    )
    expect(report).not.toContain('choose the harness')
  })

  test('with no harness leading, a missing AGENTS.md would take the file\u2019s place', async () => {
    readHarness('all')
    write('CLAUDE.md', '# claude\n')
    write('.claude/rules/r.md', '# r\n')

    expect(await describeForeignProjectConfig(project)).toContain(
      'The root instruction file Claudin loads here is `CLAUDE.md`: Phase 4 updates it in place rather than writing AGENTS.md, which would load instead of it.',
    )
  })

  test('when AGENTS.md is the file that loads, nothing is said about it', async () => {
    readHarness('all')
    write('AGENTS.md', '# agents\n')
    write('CLAUDE.md', '# claude\n')
    write('.claude/rules/r.md', '# r\n')

    expect(await describeForeignProjectConfig(project)).not.toContain('The root instruction file')
  })

  test('several agents and no harness: the model asks first, with what each answer means', async () => {
    readHarness()
    write('AGENTS.md', '# agents\n')
    write('CLAUDE.md', '# claude\n')
    write('.claude/rules/r.md', '# r\n')
    write('.codex/skills/cx/SKILL.md', '---\ndescription: cx\n---\nbody\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('### Before Phase 1: choose the harness')
    expect(report).toContain(
      'Write the answer right away, before the Phase 1 questions, into `.claudin/settings.local.json` as `"harness": "<value>"`',
    )
    expect(report).toContain('the quoted value of the line chosen, never its label')
    expect(report).toContain(
      'when `git check-ignore -q .claudin/settings.local.json` says it is not ignored, append `**/.claudin/settings.local.json` to `~/.config/git/ignore`',
    )
    expect(report).toContain('offer the first three agents and All, and name every other line in the question')
    expect(report).toMatch(/- Claude Code \(`"claude"`\): CLAUDE\.md · 1 rule · ~\d+ tokens/)
    expect(report).toMatch(/- OpenAI Codex \(`"codex"`\): AGENTS\.md · 1 skill · ~\d+ tokens/)
    expect(report).toContain('- All (`"all"`): AGENTS.md, and every agent above')
    expect(report).toContain("- None (`\"none\"`): AGENTS.md, and only Claudin's own config")
    expect(report).not.toContain('The root instruction file Claudin loads here')
  })

  test('from a folder below the root, the root\u2019s agents are listed and asked about', async () => {
    readHarness()
    write('.claude/rules/r.md', '# r\n')
    write('.codex/skills/cx/SKILL.md', '---\ndescription: cx\n---\nbody\n')
    const app = join(project, 'packages', 'app')
    mkdirSync(app, { recursive: true })

    const report = (await describeForeignProjectConfig(app, project))!

    expect(report).toContain('### Before Phase 1: choose the harness')
    expect(report).toContain('  - rules: ../../.claude/rules/ — read in place')
    expect(report).toContain('  - skills: ../../.codex/skills/ — read in place')
  })

  test('the question lists the agents heaviest first', async () => {
    readHarness()
    write('.claude/rules/r.md', '# r\n')
    write('.codex/skills/cx/SKILL.md', `---\ndescription: ${'a long description '.repeat(20)}\n---\nbody\n`)

    const report = (await describeForeignProjectConfig(project))!

    expect(report.indexOf('- OpenAI Codex (')).toBeLessThan(report.indexOf('- Claude Code ('))
  })

  test('the question copes with no instruction file at all', async () => {
    readHarness()
    write('.claude/hooks-only/x', '')
    write('.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo' }] }] },
    }))
    write('.codex/skills/cx/SKILL.md', '---\ndescription: cx\n---\nbody\n')

    const report = (await describeForeignProjectConfig(project))!

    expect(report).toContain('- Claude Code (`"claude"`): no instruction file yet: AGENTS.md is the one to create · 1 hook file')
    expect(report).toContain('- All (`"all"`): none yet: AGENTS.md is the one to create, and every agent above')
  })

  test('a harness already chosen is not asked again', async () => {
    readHarness('none')
    write('.claude/rules/r.md', '# r\n')
    write('.codex/skills/cx/SKILL.md', '---\ndescription: cx\n---\nbody\n')

    expect(await describeForeignProjectConfig(project)).not.toContain('choose the harness')
  })
})
