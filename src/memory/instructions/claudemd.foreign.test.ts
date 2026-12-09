/**
 * Other agents' rules and instruction files, read in place.
 *
 * A project laid out for Claude Code or Cursor keeps its rules in
 * `.claude/rules/` or `.cursor/rules/*.mdc`. These load right after
 * `.claudin/rules` at the same directory: the same eager/path-scoped split,
 * and one copy of a rule the project carries for several agents. The project
 * is a temp dir the original cwd points at for each test; no module is mocked,
 * and the setting that picks the agents is read through a spy.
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
import { dirname, join, sep } from 'path'

import { getNestedMemoryAttachmentsForFile } from 'src/agent/attachments/memory.js'
import {
  clearMemoryFileCaches,
  getMemoryFiles,
} from 'src/memory/instructions/claudemd.js'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'

let previousOriginalCwd: string
let project: string
let settingsSpy: ReturnType<typeof spyOn> | null = null

function write(relative: string, content: string): string {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

function link(relative: string, target: string): string {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)
  return path
}

function readHarness(harness: string, extra: Record<string, unknown> = {}): void {
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({
    harness,
    ...extra,
  } as never)
  clearMemoryFileCaches()
}

async function eagerUnderProject(): Promise<{ path: string; content: string }[]> {
  return (await getMemoryFiles())
    .filter(f => f.path.startsWith(project + sep))
    .map(f => ({ path: f.path, content: f.content }))
}

async function attachedFor(target: string): Promise<string[]> {
  const context = {
    readFileState: new FileStateCache(100, 10_000_000),
    loadedNestedMemoryPaths: new Set<string>(),
  } as unknown as ToolUseContext
  const attachments = await getNestedMemoryAttachmentsForFile(target, context, {
    toolPermissionContext: {
      additionalWorkingDirectories: new Map(),
    } as unknown as ToolPermissionContext,
  })
  return attachments
    .filter(a => a.type === 'nested_memory')
    .map(a => (a.type === 'nested_memory' ? a.path : ''))
    .filter(path => path.startsWith(project + sep))
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'foreign-rules-')))
  write('src/a.ts', 'export const a = 1\n')
  previousOriginalCwd = getOriginalCwd()
  setOriginalCwd(project)
  clearMemoryFileCaches()
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  setOriginalCwd(previousOriginalCwd)
  clearMemoryFileCaches()
  rmSync(project, { recursive: true, force: true })
})

describe('Claude Code rules (.claude/rules)', () => {
  test('an unconditional rule loads eagerly, after ours; a path-scoped one does not', async () => {
    readHarness('claude')
    const ours = write('.claudin/rules/ours.md', '# Ours\n')
    const always = write('.claude/rules/always.md', '# Claude always\n')
    const scoped = write('.claude/rules/scoped.md', '---\npaths: src/**/*.ts\n---\n# Claude scoped\n')

    const paths = (await eagerUnderProject()).map(f => f.path)

    expect(paths).toEqual([ours, always])
    expect(paths).not.toContain(scoped)
  })

  test('a path-scoped rule attaches when a file it matches is read', async () => {
    readHarness('claude')
    const scoped = write('.claude/rules/scoped.md', '---\npaths: src/**/*.ts\n---\n# Claude scoped\n')

    expect(await attachedFor(join(project, 'src', 'a.ts'))).toContain(scoped)
  })

  test('a rule in a nested directory attaches when a file under it is read', async () => {
    readHarness('claude')
    write('pkg/x.ts', 'export const x = 1\n')
    const nested = write('pkg/.claude/rules/nested.md', '# Nested\n')

    expect(await attachedFor(join(project, 'pkg', 'x.ts'))).toContain(nested)
  })

  test('our rule at the same relative path shadows it', async () => {
    readHarness('claude')
    const ours = write('.claudin/rules/style/same.md', '# Ours\n')
    write('.claude/rules/style/same.md', '# Theirs, diverged\n')

    expect(await eagerUnderProject()).toEqual([{ path: ours, content: '# Ours\n' }])
  })

  test('a copy with the same bytes under another name loads once', async () => {
    readHarness('claude')
    const ours = write('.claudin/rules/testing.md', '# Run bun test\n')
    write('.claude/rules/tests.md', '# Run bun test\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([ours])
  })

  test('a link to our rule loads the original once', async () => {
    readHarness('claude')
    const base = write('.claudin/rules/base.md', '# Base\n')
    link('.claude/rules/link.md', '../../.claudin/rules/base.md')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([base])
  })

  test('a rules directory linked to ours loads every rule once', async () => {
    readHarness('claude')
    const a = write('.claudin/rules/a.md', '# A\n')
    const b = write('.claudin/rules/b.md', '# B\n')
    link('.claude/rules', '../.claudin/rules')

    expect((await eagerUnderProject()).map(f => f.path).sort()).toEqual([a, b])
  })

  test('nothing from .claude loads when the agent is not enabled', async () => {
    readHarness('none')
    const ours = write('.claudin/rules/ours.md', '# Ours\n')
    write('.claude/rules/always.md', '# Claude always\n')
    write('.claude/rules/scoped.md', '---\npaths: src/**/*.ts\n---\n# Claude scoped\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([ours])
    expect(await attachedFor(join(project, 'src', 'a.ts'))).toEqual([])
  })
})

describe('Cursor rules (.cursor/rules/*.mdc), translated', () => {
  test('an alwaysApply rule loads eagerly as its translation', async () => {
    readHarness('cursor')
    const always = write('.cursor/rules/always.mdc', '---\nalwaysApply: true\ndescription: House style\n---\nUse tabs.\n')

    expect(await eagerUnderProject()).toEqual([
      { path: always, content: 'House style\n\nUse tabs.\n' },
    ])
  })

  test('a globs rule attaches when a file it matches is read, not before', async () => {
    readHarness('cursor')
    const scoped = write('.cursor/rules/ts.mdc', '---\nglobs: src/**/*.ts\n---\nStrict types.\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([])
    expect(await attachedFor(join(project, 'src', 'a.ts'))).toContain(scoped)
  })

  test('our rule of the translated name shadows it', async () => {
    readHarness('cursor')
    const ours = write('.claudin/rules/always.md', '# Ours\n')
    write('.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\nTheirs.\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([ours])
  })

  test('a rule /import already copied into .claudin loads once', async () => {
    readHarness('cursor')
    const imported = write('.claudin/rules/always.md', 'Use tabs.\n')
    write('.cursor/rules/always-too.mdc', '---\nalwaysApply: true\n---\nUse tabs.\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([imported])
  })

  test('claudeMdExcludes leaves a translated rule out', async () => {
    readHarness('cursor', { claudeMdExcludes: ['**/.cursor/rules/skip.mdc'] })
    const kept = write('.cursor/rules/keep.mdc', '---\nalwaysApply: true\n---\nKeep.\n')
    write('.cursor/rules/skip.mdc', '---\nalwaysApply: true\n---\nSkip.\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([kept])
  })
})

describe('opencode instructions (opencode.json)', () => {
  test('the files it lists inside the project load after the walk, once', async () => {
    readHarness('opencode')
    const agents = write('AGENTS.md', '# Agents\n')
    const style = write('docs/style.md', '# Style\n')
    write(
      'opencode.json',
      JSON.stringify({
        instructions: ['AGENTS.md', 'docs/style.md', 'https://example.invalid/x.md'],
      }),
    )

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([agents, style])
  })

  test('nothing loads when opencode is not enabled', async () => {
    readHarness('claude')
    write('docs/style.md', '# Style\n')
    write('opencode.json', JSON.stringify({ instructions: ['docs/style.md'] }))

    expect(await eagerUnderProject()).toEqual([])
  })
})

describe('instruction files of other agents', () => {
  test('.claude/CLAUDE.md loads when there is no AGENTS.md or CLAUDE.md', async () => {
    readHarness('claude')
    const dotClaude = write('.claude/CLAUDE.md', '# From Claude Code\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([dotClaude])
  })

  test('AGENTS.md prevails over CLAUDE.md, .claude/CLAUDE.md and GEMINI.md', async () => {
    readHarness('all')
    const agents = write('AGENTS.md', '# Agents\n')
    write('CLAUDE.md', '# Claude\n')
    write('.claude/CLAUDE.md', '# Dot Claude\n')
    write('GEMINI.md', '# Gemini\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([agents])
  })

  test('with Claude Code chosen, CLAUDE.md wins over AGENTS.md', async () => {
    readHarness('claude')
    write('AGENTS.md', '# Agents\n')
    const claude = write('CLAUDE.md', '# Claude\n')
    write('GEMINI.md', '# Gemini\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([claude])
  })

  test('with Claude Code chosen and no CLAUDE.md, .claude/CLAUDE.md wins over AGENTS.md', async () => {
    readHarness('claude')
    write('AGENTS.md', '# Agents\n')
    const dotClaude = write('.claude/CLAUDE.md', '# Dot Claude\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([dotClaude])
  })

  test('with Gemini chosen, GEMINI.md wins over AGENTS.md and CLAUDE.md', async () => {
    readHarness('gemini')
    write('AGENTS.md', '# Agents\n')
    write('CLAUDE.md', '# Claude\n')
    const gemini = write('GEMINI.md', '# Gemini\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([gemini])
  })

  test('with Gemini chosen and no GEMINI.md, AGENTS.md is the fallback', async () => {
    readHarness('gemini')
    const agents = write('AGENTS.md', '# Agents\n')
    write('.claude/CLAUDE.md', '# Dot Claude\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([agents])
  })

  test('GEMINI.md loads when it is the only one', async () => {
    readHarness('gemini')
    const gemini = write('GEMINI.md', '# Gemini\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([gemini])
  })

  test('QWEN.md loads when it is the only one', async () => {
    readHarness('qwen')
    const qwen = write('QWEN.md', '# Qwen\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([qwen])
  })

  test("gemini's context.fileName names the file it loads", async () => {
    readHarness('gemini')
    write('.gemini/settings.json', JSON.stringify({ context: { fileName: 'HOUSE.md' } }))
    write('GEMINI.md', '# Not this one\n')
    const house = write('HOUSE.md', '# House rules\n')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([house])
  })

  test('.claudin/CLAUDE.md linked to AGENTS.md is the same file, loaded once', async () => {
    readHarness('claude')
    const agents = write('AGENTS.md', '# Shared\n')
    link('.claudin/CLAUDE.md', '../AGENTS.md')

    expect((await eagerUnderProject()).map(f => f.path)).toEqual([agents])
  })
})
