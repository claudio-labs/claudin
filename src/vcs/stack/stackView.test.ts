import { expect, test } from 'bun:test'

import { mapRemoteStack, mapTrackedStack } from 'src/vcs/stack/stackView.js'

// What `gh stack view --json` (v0.1.1) printed for a stack made with
// `gh stack init model api ui`, before any pull request; then with some.
test('the stack the extension tracks here', () => {
  expect(
    mapTrackedStack({
      trunk: 'main',
      branches: [
        { name: 'model', isCurrent: false, isMerged: true, isQueued: false, needsRebase: false, pr: { number: 430, url: 'https://x/430', state: 'MERGED' } },
        { name: 'api', isCurrent: true, isMerged: false, isQueued: false, needsRebase: true, pr: { number: 431, url: 'https://x/431', state: 'OPEN' } },
        { name: 'ui', isCurrent: false, isMerged: false, isQueued: false, needsRebase: false },
      ],
    }),
  ).toEqual({
    trunk: 'main',
    tracked: true,
    branches: [
      { name: 'model', current: false, state: 'merged', needsRebase: false, pr: { number: 430, url: 'https://x/430' } },
      { name: 'api', current: true, state: 'open', needsRebase: true, pr: { number: 431, url: 'https://x/431' } },
      { name: 'ui', current: false, state: 'no PR', needsRebase: false },
    ],
  })
})

test('the stack GitHub knows, when the extension does not', () => {
  const entry = { isDraft: false, title: '', url: 'https://x' }
  const view = mapRemoteStack({
    number: 7,
    trunk: 'main',
    position: 2,
    size: 3,
    entries: [
      { ...entry, number: 1, branch: 'a', state: 'MERGED' },
      { ...entry, number: 2, branch: 'b', state: 'OPEN', isDraft: true },
      { ...entry, number: 3, branch: 'c', state: 'CLOSED' },
    ],
  })
  expect(view.tracked).toBe(false)
  expect(view.branches.map(b => [b.name, b.current, b.state])).toEqual([
    ['a', false, 'merged'],
    ['b', true, 'draft'],
    ['c', false, 'closed'],
  ])
})
