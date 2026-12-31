/**
 * What a Read attaches when more than one checkout of the project is around:
 * the session in a worktree, a sub-agent in its own, a worktree read from the
 * main checkout. The project's globs hold in every checkout, and each file
 * gets the rules of the checkout it is in, once.
 *
 * Real repositories and worktrees; the session's directories are pointed at
 * them for the length of each test, and no module is mocked.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'path'
import { getNestedMemoryAttachmentsForFile } from 'src/agent/attachments/memory.js'
import { clearMemoryFileCaches, getMemoryFiles } from 'src/memory/instructions/claudemd.js'
import { hasExternalClaudeMdIncludes } from 'src/memory/instructions/claudemd/externalIncludes.js'
import { getPrivateMemPath } from 'src/memory/memdir/paths.js'
import { resetPathScopedMemoryCache } from 'src/memory/memdir/pathScopedMemories.js'
import { getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot } from 'src/platform/bootstrap/state.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { type Checkouts, git, makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'

const scoped = (glob: string, body: string) => `---\npaths:\n  - "${glob}"\n---\n\n${body}\n`

const RULES = {
  '.claudin/rules/always.md': 'ALWAYS\n',
  '.claudin/rules/anchored.md': scoped('src/**/*.ts', 'ANCHORED'),
  '.claudin/rules/floating.md': scoped('**/*.ts', 'FLOATING'),
}
const TRACKED = { 'AGENTS.md': 'AGENTS\n', 'src/a.ts': 'export const a = 1\n' }

const savedEnv = { config: process.env.CLAUDIN_CONFIG_DIR, simple: process.env.CLAUDIN_SIMPLE, off: process.env.CLAUDIN_DISABLE_AUTO_MEMORY }
let savedCwd: string
let savedProjectRoot: string
let repo: Checkouts

function clearCaches(): void {
  clearMemoryFileCaches()
  getPrivateMemPath.cache.clear?.()
  resetPathScopedMemoryCache()
}

/** The session as it stands once it works in `cwd`, started in `project`. */
function sessionIn(cwd: string, project = cwd): void {
  setOriginalCwd(cwd)
  setProjectRoot(project)
  clearCaches()
}

beforeEach(() => {
  savedCwd = getOriginalCwd()
  savedProjectRoot = getProjectRoot()
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_DISABLE_AUTO_MEMORY
})

afterEach(() => {
  sessionIn(savedCwd, savedProjectRoot)
  for (const [key, value] of [['CLAUDIN_CONFIG_DIR', savedEnv.config], ['CLAUDIN_SIMPLE', savedEnv.simple], ['CLAUDIN_DISABLE_AUTO_MEMORY', savedEnv.off]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  repo.remove()
})

function project(tracked: Record<string, string>): Checkouts {
  repo = makeCheckouts(tracked)
  process.env.CLAUDIN_CONFIG_DIR = join(repo.base, 'config')
  return repo
}

function makeContext(): ToolUseContext {
  return {
    readFileState: new FileStateCache(100, 10_000_000),
    loadedNestedMemoryPaths: new Set<string>(),
  } as unknown as ToolUseContext
}

/** What a Read of `<root>/src/a.ts` attaches, as paths under the fixture. `allowed` is what the agent may read beside the session's directory. */
async function attachedOnRead(root: string, allowed: string[] = [], context = makeContext()): Promise<string[]> {
  const additionalWorkingDirectories = new Map(allowed.map(path => [path, { path, source: 'session' }]))
  const attachments = await getNestedMemoryAttachmentsForFile(join(root, 'src', 'a.ts'), context, {
    toolPermissionContext: { additionalWorkingDirectories } as never,
  })
  return attachments
    .flatMap(a => (a.type === 'nested_memory' && a.path.startsWith(repo.base) ? [a.path.slice(repo.base.length + 1)] : []))
    .sort()
}

const alwaysOn = async () =>
  (await getMemoryFiles()).filter(f => f.type === 'Project' && f.path.startsWith(repo.base)).map(f => f.path.slice(repo.base.length + 1)).sort()

describe('memories with `paths:`', () => {
  const MEMORY = '.claudin/memory/team/a.md'
  const memories = { [MEMORY]: scoped('src/a.ts', 'MEMORY') }

  test('attach in the main checkout and in a worktree, nested or beside it', async () => {
    const { base, main, addWorktree } = project(TRACKED)
    writeFiles(main, memories)
    for (const root of [main, addWorktree('nested'), addWorktree('sibling', join(base, 'sibling'))]) {
      sessionIn(root)
      expect(await attachedOnRead(root)).toEqual([join('main', MEMORY)])
    }
  })

  test('attach when the session entered the worktree, or a sub-agent works in its own', async () => {
    const { main, addWorktree } = project(TRACKED)
    writeFiles(main, memories)
    const worktree = addWorktree('feature')
    sessionIn(worktree, main)
    expect(await attachedOnRead(worktree)).toEqual([join('main', MEMORY)])
    sessionIn(main)
    expect(await attachedOnRead(worktree)).toEqual([join('main', MEMORY)])
  })
})

describe('rules with `paths:`', () => {
  const inWorktree = (name: string, ...rules: string[]) => rules.map(rule => join('main', '.claudin', 'worktrees', name, '.claudin', 'rules', `${rule}.md`))

  test('a session in a nested worktree gets the worktree’s copy, not the main checkout’s too', async () => {
    const { main, addWorktree } = project({ ...TRACKED, ...RULES })
    const worktree = addWorktree('feature')
    writeFiles(main, { '.claudin/rules/floating.md': scoped('**/*.ts', 'FLOATING, on main') })
    sessionIn(worktree)
    expect(await attachedOnRead(worktree)).toEqual(inWorktree('feature', 'anchored', 'floating'))
  })

  test('a sub-agent’s worktree gets its own, whichever checkout the session is in', async () => {
    const { main, addWorktree } = project({ ...TRACKED, ...RULES })
    const session = addWorktree('feature')
    const agent = addWorktree('agent-a1234567')
    sessionIn(main)
    expect(await attachedOnRead(agent)).toEqual(inWorktree('agent-a1234567', 'anchored', 'floating'))
    // Beside the session's directory rather than under it: runAgent.ts makes
    // it one of the agent's own.
    sessionIn(session)
    expect(await attachedOnRead(agent, [agent])).toEqual(inWorktree('agent-a1234567', 'anchored', 'floating'))
  })

  test('what the session already carries is left out, unless the worktree’s differs', async () => {
    const { addWorktree } = project({ ...TRACKED, ...RULES })
    const session = addWorktree('feature')
    const agent = addWorktree('agent-a1234567')
    sessionIn(session)
    const context = makeContext()
    expect(await attachedOnRead(session, [], context)).toEqual(inWorktree('feature', 'anchored', 'floating'))
    writeFiles(agent, { '.claudin/rules/always.md': 'ALWAYS, changed by the agent\n' })
    expect(await attachedOnRead(agent, [agent], context)).toEqual(inWorktree('agent-a1234567', 'always'))
  })

  test('a copy in context counts whichever way it came', async () => {
    const { addWorktree } = project({ ...TRACKED, ...RULES })
    const session = addWorktree('feature')
    const agent = addWorktree('agent-a1234567')
    sessionIn(session)
    const path = join(session, '.claudin', 'rules', 'floating.md')
    const read = makeContext()
    read.readFileState.set(path, { content: RULES['.claudin/rules/floating.md'], timestamp: 0, offset: undefined, limit: undefined })
    const attached = makeContext()
    attached.loadedNestedMemoryPaths!.add(path)
    for (const context of [read, attached]) {
      expect(await attachedOnRead(agent, [agent], context)).toEqual(inWorktree('agent-a1234567', 'anchored'))
    }
  })

  // A submodule, or a clone the project ignores.
  test('a file in a repository inside the worktree follows the worktree', async () => {
    const { main, addWorktree } = project({ ...TRACKED, ...RULES })
    writeFiles(main, { '.claudin/memory/team/a.md': scoped('vendor/src/*.ts', 'MEMORY') })
    const worktree = addWorktree('feature')
    const vendor = join(worktree, 'vendor')
    writeFiles(vendor, { 'src/a.ts': '' })
    git(vendor, 'init', '-q')
    for (const session of [main, worktree]) {
      sessionIn(session)
      expect(await attachedOnRead(vendor)).toEqual([join('main', '.claudin', 'memory', 'team', 'a.md'), ...inWorktree('feature', 'floating')])
    }
  })

  test('the user’s own rules hold there too', async () => {
    const { main, base, addWorktree } = project(TRACKED)
    writeFiles(base, { 'config/rules/mine.md': scoped('src/**/*.ts', 'MINE') })
    const agent = addWorktree('agent-a1234567')
    sessionIn(main)
    expect(await attachedOnRead(agent)).toEqual([join('config', 'rules', 'mine.md')])
  })
})

describe('a project that keeps `.claudin/` out of git', () => {
  test('a worktree has none, so the main checkout’s rules hold in it', async () => {
    const { base, main, addWorktree } = project({ ...TRACKED, '.gitignore': '/.claudin\n' })
    writeFiles(main, RULES)
    const rules = (...names: string[]) => names.map(name => join('main', '.claudin', 'rules', `${name}.md`))
    for (const worktree of [addWorktree('nested'), addWorktree('sibling', join(base, 'sibling'))]) {
      sessionIn(worktree)
      expect(await alwaysOn()).toEqual([...rules('always'), join(worktree.slice(base.length + 1), 'AGENTS.md')].sort())
      expect(await attachedOnRead(worktree)).toEqual(rules('anchored', 'floating'))
    }
  })

  test('a sub-agent’s worktree gets them without the always-on ones again', async () => {
    const { main, addWorktree } = project({ ...TRACKED, '.gitignore': '/.claudin\n' })
    writeFiles(main, RULES)
    const agent = addWorktree('agent-a1234567')
    sessionIn(main)
    expect(await attachedOnRead(agent)).toEqual(['anchored', 'floating'].map(name => join('main', '.claudin', 'rules', `${name}.md`)))
  })

  test('one written in the worktree adds to them, and wins over the one it is named after', async () => {
    const { main, addWorktree } = project({ ...TRACKED, '.gitignore': '.claudin/rules/\n' })
    writeFiles(main, RULES)
    const worktree = addWorktree('feature')
    writeFiles(worktree, { '.claudin/rules/here.md': 'HERE\n', '.claudin/rules/floating.md': scoped('**/*.ts', 'FLOATING, here') })
    const here = (name: string) => join('main', '.claudin', 'worktrees', 'feature', '.claudin', 'rules', `${name}.md`)
    sessionIn(worktree)
    expect((await alwaysOn()).filter(path => path.includes('rules'))).toEqual([join('main', '.claudin', 'rules', 'always.md'), here('here')])
    expect(await attachedOnRead(worktree)).toEqual([join('main', '.claudin', 'rules', 'anchored.md'), here('floating')])
  })
})

describe('the main checkout’s rules read in a worktree', () => {
  const IGNORING = { ...TRACKED, '.gitignore': '/.claudin\n' }

  test('bring what they include', async () => {
    const { base, main, addWorktree } = project({ ...IGNORING, 'docs/style.md': 'STYLE\n' })
    writeFiles(main, { '.claudin/rules/always.md': 'See @../../docs/style.md\n' })
    for (const worktree of [addWorktree('nested'), addWorktree('sibling', join(base, 'sibling'))]) {
      sessionIn(worktree)
      expect(await alwaysOn()).toContain(join('main', 'docs', 'style.md'))
      // Nor is the user asked to allow a file from outside the project.
      expect(hasExternalClaudeMdIncludes(await getMemoryFiles())).toBe(false)
    }
  })

  // The user allows what a project includes from outside it.
  test('are the only thing that includes a file of another checkout without asking', async () => {
    const { base, main, addWorktree } = project({ ...TRACKED, 'AGENTS.md': 'See @../sibling/notes.md\n' })
    const sibling = addWorktree('sibling', join(base, 'sibling'))
    writeFiles(main, { 'notes.md': 'NOTES\n' })
    writeFiles(sibling, { 'notes.md': 'NOTES\n', 'AGENTS.md': 'See @../main/notes.md\n' })
    for (const root of [main, sibling]) {
      sessionIn(root)
      expect(await alwaysOn()).toEqual([join(root.slice(base.length + 1), 'AGENTS.md')])
    }
    // Nor for an agent in a worktree of its own.
    const agent = addWorktree('agent-a1234567', join(base, 'agent'))
    writeFiles(agent, { 'AGENTS.md': 'By an agent. See @../main/notes.md\n' })
    expect(await attachedOnRead(agent, [agent])).toEqual([join('agent', 'AGENTS.md')])
  })

  test('come before another agent’s of the same name', async () => {
    const { main, addWorktree } = project({
      ...IGNORING,
      ...Object.fromEntries(['style', 'theirs'].flatMap(name => [
        [`.claude/rules/${name}.md`, `${name}, for Claude Code\n`],
        [`.cursor/rules/${name}.mdc`, `---\nalwaysApply: true\n---\n${name}, for Cursor\n`],
      ])),
    })
    writeFiles(main, { '.claudin/rules/style.md': 'OURS\n' })
    const worktree = addWorktree('feature')
    for (const [harness, theirs] of [['claude', '.claude/rules/theirs.md'], ['cursor', '.cursor/rules/theirs.mdc']] as const) {
      const settings = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({ harness } as never)
      try {
        sessionIn(worktree)
        expect((await alwaysOn()).filter(path => path.includes('rules'))).toEqual([
          join('main', '.claudin', 'rules', 'style.md'),
          join('main', '.claudin', 'worktrees', 'feature', theirs),
        ])
      } finally {
        settings.mockRestore()
      }
    }
  })
})

describe('a project that tracks `.claudin/`', () => {
  test('a branch without rules has none, whatever the main checkout has', async () => {
    const { main, addWorktree } = project(TRACKED)
    writeFiles(main, RULES)
    const worktree = addWorktree('feature')
    sessionIn(worktree)
    expect((await alwaysOn()).filter(path => path.includes('rules'))).toEqual([])
    expect(await attachedOnRead(worktree)).toEqual([])
  })

  test('a rule the branch dropped does not come back from the main checkout', async () => {
    const { main, addWorktree } = project({ ...TRACKED, '.claudin/rules/kept.md': 'KEPT\n' })
    writeFiles(main, RULES)
    const worktree = addWorktree('feature')
    sessionIn(worktree)
    expect((await alwaysOn()).filter(path => path.includes('rules'))).toEqual([join('main', '.claudin', 'worktrees', 'feature', '.claudin', 'rules', 'kept.md')])
    expect(await attachedOnRead(worktree)).toEqual([])
  })
})
