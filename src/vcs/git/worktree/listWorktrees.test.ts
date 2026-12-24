import { expect, test } from 'bun:test'

import { parseWorktreeList } from 'src/vcs/git/worktree/listWorktrees.js'

const z = (...fields: string[]): string => fields.map(f => `${f}\0`).join('')

test('every attribute git prints, over the main checkout and the linked ones', () => {
  const stdout =
    z('worktree /repo', 'HEAD aaa', 'branch refs/heads/main', '') +
    z('worktree /repo/.claudin/worktrees/feature', 'HEAD bbb', 'branch refs/heads/user/feature', '') +
    z('worktree /mnt/usb wt', 'HEAD ccc', 'detached', 'locked on a removable disk', '') +
    z('worktree /gone', 'HEAD ddd', 'branch refs/heads/old', 'locked', 'prunable gitdir file points to non-existent location', '')

  expect(parseWorktreeList(stdout)).toEqual([
    { path: '/repo', main: true, bare: false, head: 'aaa', branch: 'main' },
    { path: '/repo/.claudin/worktrees/feature', main: false, bare: false, head: 'bbb', branch: 'user/feature' },
    { path: '/mnt/usb wt', main: false, bare: false, head: 'ccc', locked: 'on a removable disk' },
    {
      path: '/gone',
      main: false,
      bare: false,
      head: 'ddd',
      branch: 'old',
      locked: '',
      prunable: 'gitdir file points to non-existent location',
    },
  ])
})

test('a bare repository, and a path with a newline in it', () => {
  expect(parseWorktreeList(z('worktree /repo.git', 'bare', '') + z('worktree /a\nb', 'HEAD e', 'detached', ''))).toEqual([
    { path: '/repo.git', main: true, bare: true },
    { path: '/a\nb', main: false, bare: false, head: 'e' },
  ])
})

test('no output is no worktree', () => {
  expect(parseWorktreeList('')).toEqual([])
})
