import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { removeWorktree } from 'src/vcs/git/worktree/removeWorktree.js'
import { parseWorktreeChanges, readWorktreeChanges } from 'src/vcs/git/worktree/worktreeChanges.js'

test('files and commits, from the headers and the entries', () => {
  const stdout = [
    '# branch.oid 1234',
    '# branch.head card-api',
    '# branch.upstream origin/card-api',
    '# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 a a src/a.ts',
    '2 R. N... 100644 100644 100644 b b R100 src/c.ts\tsrc/b.ts',
    '? notes.md',
    '',
  ].join('\n')
  expect(parseWorktreeChanges(stdout)).toEqual({ files: 3, ahead: 2, behind: 1 })
  // No upstream: git prints no branch.ab.
  expect(parseWorktreeChanges('# branch.oid 1\n# branch.head x\n')).toEqual({ files: 0, ahead: 0, behind: 0 })
})

test('on a real worktree: read, refused while dirty, removed when clean, its branch kept', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wt-remove-')))
  const repo = join(dir, 'repo')
  const worktree = join(dir, 'wt')
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
    return result.stdout
  }
  try {
    git('init', '-q', '-b', 'main', repo)
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init')
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'mine', worktree)
    writeFileSync(join(worktree, 'wip.txt'), 'unsaved')

    expect(await readWorktreeChanges(worktree)).toEqual({ files: 1, ahead: 0, behind: 0 })
    await expect(removeWorktree(repo, worktree)).rejects.toThrow(/contains modified or untracked files/)
    expect(existsSync(join(worktree, 'wip.txt'))).toBe(true)

    rmSync(join(worktree, 'wip.txt'))
    await removeWorktree(repo, worktree)
    expect(existsSync(worktree)).toBe(false)
    expect(git('-C', repo, 'branch', '--list', 'mine')).toContain('mine')
    expect(await readWorktreeChanges(worktree)).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
