import { describe, expect, test } from 'bun:test'
import { changedFilesText, emptyListMessage } from 'src/vcs/diff/ui/changeCount.js'
import type { RepoGroup } from 'src/vcs/diff/ui/types.js'

const group = (extra: Partial<RepoGroup> = {}): RepoGroup => ({
  root: '/r',
  name: 'r',
  branch: 'main',
  files: [],
  hunks: new Map(),
  ...extra,
})

describe('changedFilesText', () => {
  test('counts the files', () => {
    expect(changedFilesText(0)).toBe('0 files changed')
    expect(changedFilesText(1)).toBe('1 file changed')
    expect(changedFilesText(73)).toBe('73 files changed')
  })

  test('and says when they may not be all', () => {
    expect(changedFilesText(3, true)).toBe('3 files changed, git could not read the rest')
  })
})

describe('emptyListMessage', () => {
  test('clean is for a tree git read and found clean', () => {
    expect(emptyListMessage('working', [group()])).toBe('Working tree is clean')
  })

  test('and not for one it could not read', () => {
    expect(emptyListMessage('working', [group(), group({ unread: true })])).toBe(
      'Could not read the changes: git failed or took too long',
    )
  })

  test('the other sources never speak of the working tree', () => {
    expect(emptyListMessage('turn', [group()])).toBe('No file changes in this turn')
    expect(emptyListMessage('stash', [])).toBe('Loading stash…')
    expect(emptyListMessage('stash', [group()])).toBe('No files to show in this stash')
  })

  test('nor does the main checkout when it stands in for a worktree', () => {
    expect(emptyListMessage('working', [group()], true)).toBe('The main checkout is clean')
  })
})
