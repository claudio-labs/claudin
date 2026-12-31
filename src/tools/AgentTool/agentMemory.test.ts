/**
 * Where an agent's own memory (`memory: project | local | user`) is. The
 * project's is one for every checkout: an isolated agent runs in a worktree
 * that is deleted when it ends, and what it learned went with it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join, sep } from 'path'
import { getMemoryBaseDir } from 'src/memory/memdir/paths.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { getAgentMemoryDir, isAgentMemoryPath } from 'src/tools/AgentTool/agentMemory.js'
import { type Checkouts, makeCheckouts } from 'src/vcs/git/__testutils__/checkouts.js'

let repo: Checkouts
let worktrees: string[]

beforeAll(() => {
  repo = makeCheckouts()
  worktrees = [repo.addWorktree('agent-a1234567'), repo.addWorktree('sibling', join(repo.base, 'sibling'))]
})

afterAll(() => repo.remove())

const inProject = (dir: string) => join(repo.main, '.claudin', dir, 'my-plugin-reviewer') + sep

describe('from a worktree', () => {
  test('project and local memory are the main checkout’s, and an agent may write there', () => {
    for (const worktree of worktrees) {
      runWithCwdOverride(worktree, () => {
        expect(getAgentMemoryDir('my-plugin:reviewer', 'project')).toBe(inProject('agent-memory'))
        expect(getAgentMemoryDir('my-plugin:reviewer', 'local')).toBe(inProject('agent-memory-local'))
        for (const dir of ['agent-memory', 'agent-memory-local']) {
          expect(isAgentMemoryPath(join(inProject(dir), 'lesson.md'))).toBe(true)
          expect(isAgentMemoryPath(join(worktree, '.claudin', dir, 'reviewer', 'lesson.md'))).toBe(false)
        }
      })
    }
  })

  test('nothing else of the main checkout passes for it', () => {
    runWithCwdOverride(worktrees[0]!, () => {
      expect(isAgentMemoryPath(join(repo.main, '.claudin', 'settings.json'))).toBe(false)
      expect(isAgentMemoryPath(`${inProject('agent-memory')}..${sep}..${sep}settings.json`)).toBe(false)
    })
  })
})

test('a bare repository has no main checkout, so they stay in its worktree', () => {
  const { worktree } = repo.addBareClone()
  runWithCwdOverride(worktree, () => {
    expect(getAgentMemoryDir('reviewer', 'project')).toBe(join(worktree, '.claudin', 'agent-memory', 'reviewer') + sep)
  })
})

test('in the main checkout they are where they were, and user memory is the user’s from anywhere', () => {
  runWithCwdOverride(repo.main, () => {
    expect(getAgentMemoryDir('my-plugin:reviewer', 'local')).toBe(inProject('agent-memory-local'))
  })
  runWithCwdOverride(worktrees[0]!, () => {
    expect(getAgentMemoryDir('reviewer', 'user')).toBe(join(getMemoryBaseDir(), 'agent-memory', 'reviewer') + sep)
  })
})
