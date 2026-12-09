import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import * as os from 'os'
import { dirname, join } from 'path'

import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { makeGitProject } from 'src/platform/foreignConfig/__testutils__/gitProject.js'
import {
  describeHarnessContents,
  detectProjectHarnesses,
  estimateAllTokens,
  findProjectConfig,
  formatHarnessTokens,
  harnessesToOffer,
  readText,
  saveHarness,
} from 'src/platform/foreignConfig/harnesses.js'
import { clearForeignConfigCaches, getHarness } from 'src/platform/foreignConfig/inPlace.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'

const roots: string[] = []
let project: string
let settingsSpy: ReturnType<typeof spyOn> | null = null

function write(relative: string, content: string): string {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

function readHarness(harness?: string): void {
  settingsSpy?.mockRestore()
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (harness === undefined ? {} : { harness }) as never,
  )
}

/** One byte per token, so a figure is the length of the text it counts. */
const BYTE = 1

const ALWAYS_RULE = 'Run bun test.\n'
const CLAUDEMD = '# Claude\n'
const GEMINI_MD = '# Gemini\n'
const AGENTS_MD = '# Agents\n'
const STYLE = '# Style\n'

function multiHarnessProject(): void {
  write('AGENTS.md', AGENTS_MD)
  write('CLAUDE.md', CLAUDEMD)
  write('.claude/CLAUDE.md', '# Dot Claude\n')
  write('.claude/rules/always.md', ALWAYS_RULE)
  write('.claude/rules/nested/scoped.md', '---\npaths: src/**\n---\nOnly for src.\n')
  write('.claude/skills/cs/SKILL.md', '---\ndescription: claude skill\n---\nbody\n')
  write('.claude/commands/cc.md', '---\ndescription: claude command\n---\nrun\n')
  write('.claude/agents/ca.md', '---\nname: ca\ndescription: claude agent\n---\nprompt\n')
  write('.claude/settings.json', JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo' }] }] },
  }))
  write('GEMINI.md', GEMINI_MD)
  write('.gemini/commands/gem.toml', 'description = "gemini command"\nprompt = "go"\n')
  write('.opencode/command/oc.md', '---\ndescription: opencode command\n---\nrun\n')
  write('opencode.json', JSON.stringify({ instructions: ['docs/style.md'] }))
  write('docs/style.md', STYLE)
  write('.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\nAlways.\n')
  write('.cursor/rules/manual.mdc', '---\ndescription: by hand\n---\nManual.\n')
  // Vendor-neutral: read whatever the harness, so no agent's.
  write('.agents/skills/neutral/SKILL.md', '---\ndescription: neutral\n---\nbody\n')
}

beforeEach(() => {
  project = makeGitProject(realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'harnesses-'))))
  roots.push(project)
  readHarness()
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  clearForeignConfigCaches()
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('detectProjectHarnesses', () => {
  test('finds each agent with config here, in registry order', async () => {
    multiHarnessProject()
    const found = await detectProjectHarnesses(project, project, BYTE)
    expect(found.map(h => h.id)).toEqual(['claude', 'gemini', 'opencode', 'cursor'])
    expect(found.map(h => h.label)).toEqual(['Claude Code', 'Gemini CLI', 'opencode', 'Cursor'])
  })

  test('counts what Claude Code would load, and what it costs', async () => {
    multiHarnessProject()
    const [claude] = await detectProjectHarnesses(project, project, BYTE)
    expect(claude!.counts).toEqual({
      rules: 2,
      skills: 1,
      commands: 1,
      agents: 1,
      hooks: 1,
      instructions: 0,
    })
    expect(claude!.instructionFile).toBe(join(project, 'CLAUDE.md'))
    expect(claude!.instructionTokens).toBe(CLAUDEMD.length)
    // The scoped rule costs nothing until a file under src/ is touched.
    expect(claude!.tokens).toBe(
      CLAUDEMD.length +
        ALWAYS_RULE.length +
        'cs: claude skill'.length +
        'cc: claude command'.length +
        'ca: claude agent'.length,
    )
  })

  test('the others: their own instruction file, or AGENTS.md, and what they list', async () => {
    multiHarnessProject()
    const [, gemini, opencode, cursor] = await detectProjectHarnesses(project, project, BYTE)

    expect(gemini!.instructionFile).toBe(join(project, 'GEMINI.md'))
    expect(gemini!.counts.commands).toBe(1)

    expect(opencode!.instructionFile).toBe(join(project, 'AGENTS.md'))
    expect(opencode!.counts).toMatchObject({ commands: 1, instructions: 1 })
    expect(opencode!.tokens).toBe(
      AGENTS_MD.length + 'oc: opencode command'.length + STYLE.length,
    )

    expect(cursor!.counts).toMatchObject({ rules: 1, skills: 1 })
  })

  test('AGENTS.md and CLAUDE.md alone make no agent', async () => {
    write('AGENTS.md', AGENTS_MD)
    write('CLAUDE.md', CLAUDEMD)
    write('.agents/skills/neutral/SKILL.md', '---\ndescription: neutral\n---\nbody\n')
    expect(await detectProjectHarnesses(project)).toEqual([])
  })

  test('an instruction file of its own is enough', async () => {
    write('QWEN.md', '# Qwen\n')
    const found = await detectProjectHarnesses(project, project, BYTE)
    expect(found.map(h => [h.id, h.instructionFile, h.counts.rules])).toEqual([
      ['qwen', join(project, 'QWEN.md'), 0],
    ])
  })

  test('an agent whose instruction file is missing loads none', async () => {
    write('.codex/skills/cx/SKILL.md', '---\ndescription: codex\n---\nbody\n')
    const [codex] = await detectProjectHarnesses(project, project, BYTE)
    expect(codex!.instructionFile).toBeNull()
    expect(codex!.instructionTokens).toBe(0)
    expect(codex!.tokens).toBe('cx: codex'.length)
  })

  test('a description that is not text costs only the name', async () => {
    write('.claude/skills/bare/SKILL.md', '---\ndescription: 42\n---\nbody\n')
    const [claude] = await detectProjectHarnesses(project, project, BYTE)
    expect(claude!.tokens).toBe('bare: '.length)
  })

  test('skips what cannot be read, as the loaders do', async () => {
    write('.claude/rules/ok.md', ALWAYS_RULE)
    write('.claude/rules/notes.txt', 'not a rule\n')
    symlinkSync(join(project, 'missing.md'), join(project, '.claude/rules/dangling.md'))
    mkdirSync(join(project, '.claude/skills/odd/SKILL.md'), { recursive: true })
    const [claude] = await detectProjectHarnesses(project, project, BYTE)
    expect(claude!.counts.rules).toBe(1)
    expect(claude!.counts.skills).toBe(0)
  })

  // Root reads a mode-000 folder anyway, so the case cannot be made there.
  test.skipIf(process.getuid?.() === 0)('skips a folder it cannot list instead of failing', async () => {
    write('.claude/rules/ok.md', ALWAYS_RULE)
    write('.claude/rules/private/secret.md', 'secret\n')
    write('GEMINI.md', GEMINI_MD)
    chmodSync(join(project, '.claude', 'rules', 'private'), 0o000)
    try {
      const found = await detectProjectHarnesses(project, project, BYTE)
      expect(found.map(h => [h.id, h.counts.rules])).toEqual([
        ['claude', 1],
        ['gemini', 0],
      ])
    } finally {
      chmodSync(join(project, '.claude', 'rules', 'private'), 0o755)
    }
  })

  test('from a folder below the root: what the loaders read there, up to the root', async () => {
    write('CLAUDE.md', CLAUDEMD)
    write('packages/app/CLAUDE.md', '# App\n')
    write('.claude/skills/cs/SKILL.md', '---\ndescription: claude skill\n---\nbody\n')
    write('.opencode/skills/os/SKILL.md', '---\ndescription: opencode skill\n---\nbody\n')
    const app = join(project, 'packages', 'app')

    const found = await detectProjectHarnesses(app, project, BYTE)

    expect(found.map(h => [h.id, h.counts.skills])).toEqual([
      ['claude', 1],
      ['opencode', 1],
    ])
    // Both levels' files load; the project's own is the one named.
    expect(found[0]!.instructionFile).toBe(join(project, 'CLAUDE.md'))
    expect(found[0]!.instructionTokens).toBe(CLAUDEMD.length + '# App\n'.length)
    expect((await harnessesToOffer(app, project))?.map(h => h.id)).toEqual(['claude', 'opencode'])
  })

  test('the home directory holds no project config', async () => {
    write('.claude/rules/r.md', ALWAYS_RULE)
    write('GEMINI.md', GEMINI_MD)
    const spy = spyOn(os, 'homedir').mockReturnValue(project)
    try {
      expect(await detectProjectHarnesses(project)).toEqual([])
      expect(await harnessesToOffer(project)).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('estimateAllTokens', () => {
  test('every share, and the one instruction file that loads when none leads', async () => {
    multiHarnessProject()
    const found = await detectProjectHarnesses(project, project, BYTE)
    const shares = found.reduce((sum, h) => sum + h.tokens - h.instructionTokens, 0)
    expect(estimateAllTokens(project, found, BYTE)).toBe(shares + AGENTS_MD.length)
  })

  test('without AGENTS.md or CLAUDE.md, the first agent\u2019s own file loads', async () => {
    write('.claude/rules/r.md', ALWAYS_RULE)
    write('GEMINI.md', GEMINI_MD)
    const found = await detectProjectHarnesses(project, project, BYTE)
    const shares = found.reduce((sum, h) => sum + h.tokens - h.instructionTokens, 0)
    expect(estimateAllTokens(project, found, BYTE)).toBe(shares + GEMINI_MD.length)
  })

  test('the same with a harness chosen: All is priced as All, not as the choice', async () => {
    multiHarnessProject()
    const found = await detectProjectHarnesses(project, project, BYTE)
    const unchosen = estimateAllTokens(project, found, BYTE)
    readHarness('gemini')
    expect(estimateAllTokens(project, found, BYTE)).toBe(unchosen)
  })

  test('with no instruction file at all, only the shares', async () => {
    write('.claude/rules/r.md', ALWAYS_RULE)
    write('.cursor/rules/a.mdc', '---\nalwaysApply: true\n---\nA.\n')
    const found = await detectProjectHarnesses(project, project, BYTE)
    const shares = found.reduce((sum, h) => sum + h.tokens, 0)
    expect(estimateAllTokens(project, found, BYTE)).toBe(shares)
  })
})

describe('describeHarnessContents and formatHarnessTokens', () => {
  test('the instruction file, then each non-zero count', async () => {
    multiHarnessProject()
    const [claude, gemini, opencode] = await detectProjectHarnesses(project, project, BYTE)
    expect(describeHarnessContents(claude!, project)).toBe(
      'CLAUDE.md · 2 rules · 1 skill · 1 command · 1 agent · 1 hook file',
    )
    expect(describeHarnessContents(gemini!, project)).toBe('GEMINI.md · 1 command')
    expect(describeHarnessContents(opencode!, project)).toBe(
      'AGENTS.md · 1 command · 1 listed instruction file',
    )
  })

  test('without an instruction file, only the counts', async () => {
    write('.codex/skills/a/SKILL.md', '---\ndescription: a\n---\nbody\n')
    write('.codex/skills/b/SKILL.md', '---\ndescription: b\n---\nbody\n')
    const [codex] = await detectProjectHarnesses(project)
    expect(describeHarnessContents(codex!, project)).toBe('2 skills')
  })

  test('rounds to the k', () => {
    expect(formatHarnessTokens(5800)).toBe('~5.8k tokens')
    expect(formatHarnessTokens(5000)).toBe('~5k tokens')
    expect(formatHarnessTokens(900)).toBe('~900 tokens')
  })
})

describe('harnessesToOffer', () => {
  test('two agents and no choice: offers both', async () => {
    write('.claude/rules/r.md', ALWAYS_RULE)
    write('GEMINI.md', GEMINI_MD)
    expect((await harnessesToOffer(project))?.map(h => h.id)).toEqual(['claude', 'gemini'])
  })

  test('one agent: nothing to choose', async () => {
    write('.claude/rules/r.md', ALWAYS_RULE)
    expect(await harnessesToOffer(project)).toBeNull()
  })

  test('a choice already made, all and none included, is never asked again', async () => {
    write('.claude/rules/r.md', ALWAYS_RULE)
    write('GEMINI.md', GEMINI_MD)
    for (const harness of ['claude', 'all', 'none']) {
      readHarness(harness)
      expect(await harnessesToOffer(project)).toBeNull()
    }
  })
})

describe('findProjectConfig', () => {
  test('every agent in registry order, with what it has and where', async () => {
    multiHarnessProject()
    const findings = await findProjectConfig(project)
    expect(findings.map(f => f.adapter.id)).toEqual([
      'claude',
      'openclaude',
      'codex',
      'gemini',
      'qwen',
      'opencode',
      'kimi',
      'cursor',
    ])
    const [claude] = findings
    expect(claude!.dirs).toEqual([
      { surface: 'rules', path: join(project, '.claude', 'rules') },
      { surface: 'skills', path: join(project, '.claude', 'skills') },
      { surface: 'commands', path: join(project, '.claude', 'commands') },
      { surface: 'agents', path: join(project, '.claude', 'agents') },
    ])
    expect(claude!.instructionFiles).toEqual([
      { level: project, path: join(project, '.claude', 'CLAUDE.md') },
    ])
    expect(claude!.hooks).toEqual([join(project, '.claude', 'settings.json')])
    expect(findings[7]!.translated.map(item => [item.kind, item.level])).toEqual([
      ['rule', project],
      ['skill', project],
    ])
  })
})

describe('readText', () => {
  test('null for a missing file, and for one that is not a file', () => {
    expect(readText(join(project, 'nope.md'))).toBeNull()
    mkdirSync(join(project, 'a-dir'))
    expect(readText(join(project, 'a-dir'))).toBeNull()
  })
})

describe('saveHarness', () => {
  const savedCwd = getOriginalCwd()
  const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR

  afterEach(() => {
    resetSettingsCache()
    setOriginalCwd(savedCwd)
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  })

  test('writes the choice to the project\u2019s settings.local.json', () => {
    settingsSpy?.mockRestore()
    settingsSpy = null
    setOriginalCwd(project)
    process.env.CLAUDIN_CONFIG_DIR = join(project, 'cfg')
    write('.claudin/settings.local.json', JSON.stringify({ model: 'kept' }))

    expect(saveHarness('gemini')).toBeNull()

    const file = JSON.parse(readFileSync(join(project, '.claudin', 'settings.local.json'), 'utf-8'))
    expect(file).toEqual({ model: 'kept', harness: 'gemini' })
    resetSettingsCache()
    expect(getHarness()).toBe('gemini')
  })
})
