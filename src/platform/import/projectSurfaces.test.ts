/**
 * Each adapter's `project` half, read at a directory that is NOT `ctx.cwd`.
 *
 * Reading in place calls these at every level of the project walk, so the
 * directory argument has to be what decides where they look; a surface that
 * quietly fell back to `ctx.cwd` would load the root's files at every level.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { dirname, join } from 'path'

import {
  artifactNames,
  makeFixture,
} from 'src/platform/import/__testutils__/fixtures.js'
import type { CollectorTarget } from 'src/platform/import/types.js'
import { ADAPTERS, getAdapter } from 'src/platform/import/registry.js'
import type { ForeignAgentId } from 'src/platform/import/types.js'

const fixture = makeFixture({
  project: {
    // The root has one of everything, so a surface that reads ctx.cwd instead
    // of its directory argument shows up as a root name in a nested result.
    '.opencode/commands/root-oc.md': '---\ndescription: root\n---\nroot\n',
    '.gemini/commands/root-g.toml': 'prompt = "root"\n',
    '.cursor/rules/root.mdc': '---\nalwaysApply: true\n---\nroot\n',
    'pkg/.opencode/commands/oc.md': '---\ndescription: oc\n---\nrun $ARGUMENTS\n',
    'pkg/.opencode/agent/oa.md': '---\ndescription: opencode agent\n---\nbody\n',
    'pkg/.gemini/commands/g.toml': 'prompt = "gemini {{args}}"\n',
    'pkg/.gemini/settings.json': JSON.stringify({ context: { fileName: 'AI.md' } }),
    'pkg/.qwen/commands/q.md': 'qwen\n',
    'pkg/.qwen/agents/qa.md': '---\nname: qa\ndescription: qwen agent\n---\nbody\n',
    'pkg/.cursor/rules/nested.mdc': '---\nglobs: "*.ts"\n---\nnested\n',
  },
})
const pkg = join(fixture.cwd, 'pkg')

afterAll(() => {
  rmSync(dirname(fixture.cwd), { recursive: true, force: true })
})

function translatedAt(id: ForeignAgentId, dir: string) {
  const adapter = getAdapter(id)!
  const target: CollectorTarget = { ctx: fixture, agent: id, scope: 'project' }
  return adapter.project.translated(target, dir)
}

describe('project.verbatim', () => {
  test('names the directories already in our own format, per agent', () => {
    const table = Object.fromEntries(
      ADAPTERS.map(adapter => [adapter.id, adapter.project.verbatim]),
    )
    expect(table).toEqual({
      claude: {
        rules: ['.claude/rules'],
        skills: ['.claude/skills'],
        commands: ['.claude/commands'],
        agents: ['.claude/agents'],
      },
      openclaude: {
        rules: ['.openclaude/rules'],
        skills: ['.openclaude/skills'],
        commands: ['.openclaude/commands'],
        agents: ['.openclaude/agents'],
      },
      codex: { skills: ['.codex/skills'] },
      gemini: {},
      qwen: { skills: ['.qwen/skills'] },
      opencode: { skills: ['.opencode/skills'] },
      kimi: {},
      cursor: {},
    })
  })
})

describe('project.translated', () => {
  test('opencode translates the commands and agents under the given directory only', () => {
    const plan = translatedAt('opencode', pkg)
    expect(artifactNames(plan, 'command')).toEqual(['oc'])
    expect(artifactNames(plan, 'agent')).toEqual(['oa'])
  })

  test('gemini translates its TOML commands under the given directory only', () => {
    expect(artifactNames(translatedAt('gemini', pkg), 'command')).toEqual(['g'])
  })

  test('qwen translates its commands and agents under the given directory', () => {
    const plan = translatedAt('qwen', pkg)
    expect(artifactNames(plan, 'command')).toEqual(['q'])
    expect(artifactNames(plan, 'agent')).toEqual(['qa'])
  })

  test('cursor translates the rules under the given directory only', () => {
    expect(artifactNames(translatedAt('cursor', pkg), 'rule')).toEqual(['nested'])
  })

  test('the agents whose project surfaces are all verbatim translate nothing', () => {
    for (const id of ['claude', 'openclaude', 'codex', 'kimi'] as const) {
      expect(translatedAt(id, fixture.cwd).artifacts).toEqual([])
    }
  })
})

describe('project.watch', () => {
  test('names the directories behind the translated commands and agents', () => {
    const table = Object.fromEntries(
      ADAPTERS.filter(adapter => adapter.project.watch).map(adapter => [
        adapter.id,
        adapter.project.watch,
      ]),
    )
    expect(table).toEqual({
      gemini: ['.gemini/commands'],
      qwen: ['.qwen/commands', '.qwen/agents'],
      opencode: [
        '.opencode/commands',
        '.opencode/command',
        '.opencode/agents',
        '.opencode/agent',
      ],
      cursor: ['.cursor/rules'],
    })
  })
})

describe('project.instructionFiles', () => {
  test('Claude Code reads CLAUDE.md, then the one inside its project directory', () => {
    expect(getAdapter('claude')!.project.instructionFiles!(pkg)).toEqual([
      join(pkg, 'CLAUDE.md'),
      join(pkg, '.claude', 'CLAUDE.md'),
    ])
    expect(getAdapter('openclaude')!.project.instructionFiles!(pkg)).toEqual([
      join(pkg, 'CLAUDE.md'),
      join(pkg, '.openclaude', 'CLAUDE.md'),
    ])
  })

  test('Gemini honours context.fileName from the directory it is asked about', () => {
    const gemini = getAdapter('gemini')!.project.instructionFiles!
    expect(gemini(pkg)).toEqual([join(pkg, 'AI.md')])
    expect(gemini(fixture.cwd)).toEqual([join(fixture.cwd, 'GEMINI.md')])
  })

  test('Qwen defaults to QWEN.md', () => {
    expect(getAdapter('qwen')!.project.instructionFiles!(pkg)).toEqual([
      join(pkg, 'QWEN.md'),
    ])
  })

  test('the agents whose own file is AGENTS.md declare none', () => {
    for (const id of ['codex', 'opencode', 'kimi', 'cursor'] as const) {
      expect(getAdapter(id)!.project.instructionFiles).toBeUndefined()
    }
  })
})
