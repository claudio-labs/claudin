/**
 * Where a project's `.claudin/<subdir>` is read from and written to in a
 * linked worktree. What the loaders make of it is tested beside them
 * (memory.checkouts.test.ts, loadSkillsDir.worktree.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import {
  getActualAgentFilePath,
  getActualRelativeAgentFilePath,
  getNewAgentFilePath,
  getNewRelativeAgentFilePath,
} from 'src/agent/ui/agents/agentFileUtils.js'
import { CLAUDE_CONFIG_DIRECTORIES } from 'src/memory/instructions/markdownConfigLoader.js'
import { newConfigDir, newConfigFileError, sharedConfigDir } from 'src/memory/instructions/worktreeConfig.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { runApplyPatch } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { type Checkouts, git, makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'

const SKILL = join('.claudin', 'skills', 'new', 'SKILL.md')
const BODY = '---\ndescription: new\n---\nBody.\n'

/** A repository for one test, and a worktree of it. */
function withWorktree(tracked: Record<string, string>, run: (root: string, repo: Checkouts) => void): void {
  const repo = makeCheckouts(tracked)
  try {
    run(repo.addWorktree('feature'), repo)
  } finally {
    repo.remove()
  }
}

let ignoring: Checkouts
let tracking: Checkouts
let worktree: string
let trackingWorktree: string

beforeAll(() => {
  ignoring = makeCheckouts({ '.gitignore': '.claudin/skills/\n.claudin/agents/\n' })
  writeFiles(ignoring.main, { '.claudin/skills/old/SKILL.md': BODY })
  worktree = ignoring.addWorktree('feature')
  tracking = makeCheckouts({ '.claudin/skills/old/SKILL.md': BODY })
  trackingWorktree = tracking.addWorktree('feature')
})

afterAll(() => {
  ignoring.remove()
  tracking.remove()
})

describe('sharedConfigDir', () => {
  test('is the main checkout’s directory where git keeps it out of the worktree', () => {
    expect(sharedConfigDir(worktree, 'skills')).toBe(join(ignoring.main, '.claudin', 'skills'))
  })

  test('is null where the worktree’s own is the whole of it, or there is nothing to share', () => {
    expect(sharedConfigDir(trackingWorktree, 'skills')).toBeNull()
    expect(sharedConfigDir(worktree, 'agents')).toBeNull()
    expect(sharedConfigDir(ignoring.main, 'skills')).toBeNull()
  })

  test('is null for a branch that has none, though the main checkout does', () => {
    writeFiles(tracking.main, { '.claudin/rules/a.md': 'A\n' })
    expect(sharedConfigDir(trackingWorktree, 'rules')).toBeNull()
  })

  test('is there for what a sparse checkout left out, also once the worktree adds its own', () => {
    withWorktree({ '.claudin/skills/old/SKILL.md': BODY, 'src/a.ts': '' }, (root, repo) => {
      git(root, 'sparse-checkout', 'set', '--cone', 'src')
      expect(existsSync(join(root, '.claudin', 'skills'))).toBe(false)
      writeFiles(root, { [SKILL]: BODY })
      expect(sharedConfigDir(root, 'skills')).toBe(join(repo.main, '.claudin', 'skills'))
    })
  })

  test('is told apart by directory: a package can ignore what the root tracks', () => {
    withWorktree({ '.claudin/rules/a.md': 'A\n', 'web/.gitignore': '.claudin/\n' }, (root, repo) => {
      writeFiles(repo.main, { 'web/.claudin/rules/b.md': 'B\n' })
      expect(sharedConfigDir(join(root, 'web'), 'rules')).toBe(join(repo.main, 'web', '.claudin', 'rules'))
      expect(sharedConfigDir(root, 'rules')).toBeNull()
      expect(newConfigDir(join(root, 'web'), 'rules')).toBe(join(repo.main, 'web', '.claudin', 'rules'))
      expect(newConfigDir(root, 'rules')).toBe(join(root, '.claudin', 'rules'))
    })
  })
})

describe('a new config file', () => {
  test('goes to the main checkout when git ignores the directory, and stays when it does not', () => {
    expect(newConfigDir(worktree, 'skills')).toBe(join(ignoring.main, '.claudin', 'skills'))
    // Ignored, though the main checkout has none yet
    expect(newConfigDir(worktree, 'agents')).toBe(join(ignoring.main, '.claudin', 'agents'))
    expect(newConfigDir(worktree, 'rules')).toBe(join(worktree, '.claudin', 'rules'))
    expect(newConfigDir(trackingWorktree, 'skills')).toBe(join(trackingWorktree, '.claudin', 'skills'))
    expect(newConfigDir(ignoring.main, 'skills')).toBe(join(ignoring.main, '.claudin', 'skills'))
  })

  test('is refused in the worktree with the path to use, for every directory the loaders read', () => {
    expect(newConfigFileError(join(worktree, SKILL))).toContain(join(ignoring.main, SKILL))
    withWorktree({ '.gitignore': '/.claudin\n' }, (root, repo) => {
      for (const subdir of ['rules', ...CLAUDE_CONFIG_DIRECTORIES.filter(name => name !== 'workflows')]) {
        expect(newConfigFileError(join(root, '.claudin', subdir, 'x.md'))).toContain(join(repo.main, '.claudin', subdir, 'x.md'))
      }
      // Read from the cwd alone: in the main checkout the worktree would not have it.
      expect(newConfigFileError(join(root, '.claudin', 'workflows', 'x.md'))).toBeNull()
    })
  })

  test('is judged by its own path, as git would now', () => {
    withWorktree({ '.gitignore': '.claudin/rules/*\n!.claudin/rules/team.md\n' }, root => {
      const refused = (name: string) => newConfigFileError(join(root, '.claudin', 'rules', name)) !== null
      expect([refused('team.md'), refused('mine.md')]).toEqual([false, true])
      writeFiles(root, { '.gitignore': '' })
      expect(refused('mine.md')).toBe(false)
      // By its name alone, in a directory git tracks: no worktree would read it from the main checkout.
      writeFiles(root, { '.gitignore': '*.local.md\n' })
      expect(refused('mine.local.md')).toBe(false)
    })
  })

  // Rules are read from the main checkout at every level; skills are found
  // from the session's directory up, and below it in the worktree alone.
  test('in a package is refused for a rule, the package there or not, and not for a skill', () => {
    withWorktree({ '.gitignore': '.claudin/\n' }, (root, repo) => {
      expect(newConfigFileError(join(root, 'web', '.claudin', 'rules', 'x.md'))).toContain(join(repo.main, 'web', '.claudin', 'rules', 'x.md'))
      expect(newConfigFileError(join(root, 'web', SKILL))).toBeNull()
    })
  })

  test('stays in the worktree of a bare repository, which has no checkout to hold it', () => {
    const { worktree: root } = ignoring.addBareClone()
    expect(newConfigDir(root, 'skills')).toBe(join(root, '.claudin', 'skills'))
    expect(newConfigFileError(join(root, SKILL))).toBeNull()
  })

  test('nothing else is', () => {
    writeFiles(worktree, { '.claudin/skills/here/SKILL.md': BODY })
    for (const path of [
      // Already in the worktree: an edit of what is there
      join(worktree, '.claudin', 'skills', 'here', 'SKILL.md'),
      join(worktree, '.claudin', 'settings.local.json'),
      join(worktree, '.claudin', 'rules', 'x.md'),
      join(worktree, 'src', 'a.ts'),
      join(ignoring.main, SKILL),
      join(trackingWorktree, SKILL),
    ]) {
      expect(newConfigFileError(path)).toBeNull()
    }
  })
})

describe('through the tools that write', () => {
  const context = () =>
    ({
      abortController: new AbortController(),
      readFileState: new FileStateCache(100, 10_000_000),
      updateFileHistoryState: () => {},
      getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
      options: {},
    }) as unknown as ToolUseContext

  const messageOf = (result: { result: boolean; message?: string }) => (result.result ? null : (result.message ?? ''))

  /** What each tool answers when asked to create `path`. */
  async function refusals(path: string): Promise<Array<string | null>> {
    const patchText = ['*** Begin Patch', `*** Add File: ${path}`, ...BODY.trimEnd().split('\n').map(line => `+${line}`), '*** End Patch'].join('\n')
    return [
      messageOf((await FileWriteTool.validateInput!({ file_path: path, content: BODY }, context())) as never),
      messageOf((await FileEditTool.validateInput!({ file_path: path, old_string: '', new_string: BODY } as never, context())) as never),
      await runApplyPatch({ patchText }, context(), randomUUID()).then(() => null, (e: Error) => e.message),
    ]
  }

  test('Write, Edit and Patch name the main checkout’s path, and write nothing', async () => {
    for (const refusal of await refusals(join(worktree, SKILL))) expect(refusal).toContain(join(ignoring.main, SKILL))
    expect(existsSync(join(worktree, SKILL))).toBe(false)
  })

  test('nor does a Patch move one there', async () => {
    const draft = join(worktree, 'draft.md')
    writeFiles(worktree, { 'draft.md': BODY })
    const ctx = context()
    ctx.readFileState.set(draft, { content: readFileSync(draft, 'utf8'), timestamp: Date.now(), offset: undefined, limit: undefined })
    const patchText = `*** Begin Patch\n*** Update File: ${draft}\n*** Move to: ${join(worktree, SKILL)}\n*** End Patch`
    expect(await runApplyPatch({ patchText }, ctx, randomUUID()).then(() => null, (e: Error) => e.message)).toContain(join(ignoring.main, SKILL))
    expect(existsSync(draft)).toBe(true)
  })

  test('on a branch that tracks its skills they go ahead', async () => {
    expect(await refusals(join(trackingWorktree, SKILL))).toEqual([null, null, null])
    expect(existsSync(join(trackingWorktree, SKILL))).toBe(true)
  })

  test('the /agents wizard creates there and says so', () => {
    const agent = { source: 'projectSettings', agentType: 'reviewer' } as const
    const path = join('.claudin', 'agents', 'reviewer.md')
    runWithCwdOverride(worktree, () => {
      expect(getNewAgentFilePath(agent)).toBe(join(ignoring.main, path))
      expect(getNewRelativeAgentFilePath(agent)).toBe(join(ignoring.main, path))
    })
    runWithCwdOverride(trackingWorktree, () => {
      expect(getNewAgentFilePath(agent)).toBe(join(trackingWorktree, path))
      expect(getNewRelativeAgentFilePath(agent)).toBe(path)
    })
  })

  test('and edits or deletes the copy the session loaded', () => {
    const path = join('.claudin', 'agents', 'reviewer.md')
    const loadedFrom = (root: string) =>
      ({ source: 'projectSettings', agentType: 'reviewer', baseDir: join(root, '.claudin', 'agents') }) as unknown as AgentDefinition
    runWithCwdOverride(worktree, () => {
      expect(getActualAgentFilePath(loadedFrom(worktree))).toBe(join(worktree, path))
      expect(getActualRelativeAgentFilePath(loadedFrom(worktree))).toBe(path)
      expect(getActualAgentFilePath(loadedFrom(ignoring.main))).toBe(join(ignoring.main, path))
      expect(getActualRelativeAgentFilePath(loadedFrom(ignoring.main))).toBe(join(ignoring.main, path))
    })
  })
})
