import { describe, expect, test } from 'bun:test'

import type { Worktree } from 'src/vcs/git/worktree/listWorktrees.js'
import { buildWorktreeRows, removalRefusal, type WorktreeRowsInput } from 'src/vcs/git/worktree/ui/worktreeRows.js'

const main: Worktree = { path: '/repo', main: true, bare: false, head: 'a'.repeat(40), branch: 'main' }
const card: Worktree = { path: '/repo/.claudin/worktrees/card', main: false, bare: false, head: 'b'.repeat(40), branch: 'card-api' }
const pix: Worktree = { path: '/elsewhere/pix', main: false, bare: false, head: 'c'.repeat(40) }

const rowsOf = (overrides: Partial<WorktreeRowsInput> = {}) =>
  buildWorktreeRows({
    worktrees: [main, card, pix],
    changes: new Map([
      [main.path, { files: 0, ahead: 0, behind: 0 }],
      [card.path, { files: 3, ahead: 2, behind: 1 }],
      [pix.path, { files: 0, ahead: 0, behind: 0 }],
    ]),
    liveElsewhere: [],
    currentRoot: '/repo',
    ...overrides,
  })

test('what each column says', () => {
  expect(rowsOf().map(({ name, branch, state, sync, current }) => ({ name, branch, state, sync, current }))).toEqual([
    { name: 'repo', branch: 'main', state: 'clean', sync: '', current: true },
    { name: 'card', branch: 'card-api', state: '3 changed', sync: '↑2 ↓1', current: false },
    { name: 'pix', branch: 'detached at ccccccc', state: 'clean', sync: '', current: false },
  ])
})

test('a session belongs to the deepest checkout it is in', () => {
  const live = [
    { sessionId: 's', pid: 7, cwd: `${card.path}/ai` },
    { sessionId: 't', pid: 8, cwd: '/repo/src' },
    { sessionId: 'u', pid: 9, cwd: '/another' },
  ]
  expect(rowsOf({ liveElsewhere: live, currentRoot: card.path }).map(row => [row.name, row.current, row.heldBy])).toEqual([
    ['repo', false, [8]],
    ['card', true, [7]],
    ['pix', false, []],
  ])
})

test('a bare repository is no place to work in', () => {
  const bare: Worktree = { path: '/repo.git', main: true, bare: true }
  expect(rowsOf({ worktrees: [bare, pix] }).map(row => row.name)).toEqual(['pix'])
})

describe('what cannot be removed, and why', () => {
  const refusalOf = (worktree: Worktree, overrides: Partial<WorktreeRowsInput> = {}) =>
    removalRefusal(rowsOf({ worktrees: [main, worktree], ...overrides }).at(-1)!)

  test('only a clean one that nobody is in can', () => {
    expect(refusalOf(pix)).toBeUndefined()
    expect(refusalOf({ ...card, prunable: 'gone' })).toBeUndefined()
  })

  test('the main checkout, this session’s, another one’s, a locked one', () => {
    expect(removalRefusal(rowsOf({ currentRoot: '/x' })[0]!)).toBe('This is the main checkout.')
    expect(refusalOf(pix, { currentRoot: pix.path })).toStartWith('This session works in it.')
    expect(refusalOf(pix, { liveElsewhere: [{ sessionId: 's', pid: 7, cwd: pix.path }] })).toStartWith(
      'Open in another claudin (pid 7).',
    )
    expect(refusalOf({ ...pix, locked: 'usb disk' })).toStartWith('Locked: usb disk.')
    expect(refusalOf({ ...pix, locked: '' })).toStartWith('Locked.')
  })

  test('one with work in it, or not read yet', () => {
    expect(refusalOf(card)).toBe('It has 3 uncommitted files. Commit or stash them first.')
    expect(refusalOf(card, { changes: new Map([[card.path, { files: 1, ahead: 0, behind: 0 }]]) })).toBe(
      'It has 1 uncommitted file. Commit or stash it first.',
    )
    expect(refusalOf(card, { changes: new Map() })).toBe('Still reading what is in it.')
  })
})
