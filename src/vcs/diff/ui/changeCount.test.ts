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
  test('counts what is listed', () => {
    expect(changedFilesText(0)).toBe('0 files changed')
    expect(changedFilesText(1)).toBe('1 file changed')
    expect(changedFilesText(73)).toBe('73 files changed')
  })

  test('and what is not', () => {
    expect(changedFilesText(500, 312)).toBe('500 of 812 files changed')
    expect(changedFilesText(0, 812)).toBe('812 files changed')
  })
})

describe('emptyListMessage', () => {
  test('clean is for a tree git read and found clean', () => {
    expect(emptyListMessage('working', [group()])).toBe('Working tree is clean')
  })

  test('a list too long to show is not clean', () => {
    expect(emptyListMessage('working', [group(), group({ unlisted: 812 })])).toBe(
      '812 files changed, too many to list',
    )
  })

  test('nor is one git could not read', () => {
    expect(emptyListMessage('working', [group(), group({ unread: true })])).toBe(
      'Could not read the changes: git failed or took too long',
    )
  })

  test('the other sources never speak of the working tree', () => {
    expect(emptyListMessage('turn', [group()])).toBe('No file changes in this turn')
    expect(emptyListMessage('stash', [])).toBe('Loading stash…')
    expect(emptyListMessage('stash', [group()])).toBe('No tracked files in this stash')
  })
})
