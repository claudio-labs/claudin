import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { getDirectoriesToProcess } from 'src/agent/attachments/memory.js'
import { makeCheckouts } from 'src/vcs/git/__testutils__/checkouts.js'

describe('getDirectoriesToProcess', () => {
  test('lists the directories between the cwd and the target, outermost first', () => {
    const { nestedDirs, cwdLevelDirs } = getDirectoriesToProcess('/work/app/src/a/x.ts', '/work/app')
    expect(nestedDirs).toEqual(['/work/app/src', '/work/app/src/a'])
    expect(cwdLevelDirs).toEqual(['/work', '/work/app'])
  })

  test('a target directly in the cwd has no nested directories', () => {
    expect(getDirectoriesToProcess('/work/app/x.ts', '/work/app').nestedDirs).toEqual([])
  })

  test('a sibling directory that shares the cwd as a name prefix is not nested', () => {
    expect(getDirectoriesToProcess('/work/app-backend/src/x.ts', '/work/app').nestedDirs).toEqual([])
  })

  test('in a worktree, the checkout above it is left out and what is above the repository is not', () => {
    const repo = makeCheckouts()
    try {
      const worktree = repo.addWorktree('feature')
      const target = join(worktree, 'src', 'x.ts')
      const own = [worktree, join(worktree, 'src')]
      const inside = getDirectoriesToProcess(target, worktree)
      expect(inside.nestedDirs).toEqual([join(worktree, 'src')])
      expect(inside.cwdLevelDirs.filter(dir => dir.startsWith(repo.base))).toEqual([repo.base, worktree])
      expect(getDirectoriesToProcess(target, repo.main).nestedDirs).toEqual(own)
      // Started above both checkouts: the directory between belongs to neither.
      const beside = repo.addWorktree('beside', join(repo.base, 'team', 'beside'))
      expect(getDirectoriesToProcess(join(beside, 'x.ts'), repo.base).nestedDirs).toEqual([join(repo.base, 'team'), beside])
    } finally {
      repo.remove()
    }
  })
})
