import { expect, test } from 'bun:test'

import type { KnownStack, StackEntry } from 'src/vcs/stack/prStack.js'
import { getStackDelta, renderStack } from 'src/vcs/stack/stackDelta.js'

const entry = (number: number, branch: string, state: StackEntry['state'] = 'OPEN'): StackEntry => ({
  number,
  branch,
  state,
  isDraft: false,
  title: '',
  url: '',
})

const known: KnownStack = {
  branch: 'card-api',
  stack: {
    number: 7,
    trunk: 'main',
    position: 3,
    size: 4,
    entries: [entry(429, 'card-db', 'MERGED'), entry(430, 'card-model'), entry(431, 'card-api'), entry(432, 'card-ui')],
  },
  needsRebase: false,
}

const announced = (content: string) => ({ type: 'attachment', attachment: { type: 'stack_delta', content } })

test('names the chain, the branch’s place in it and its base', () => {
  expect(renderStack(known)).toBe(
    'The current branch is in a stack of pull requests, bottom first: main ← card-db #429 (merged) ← card-model #430 ← card-api #431 (current) ← card-ui #432. ' +
      'Its base is card-model: diff against that, and open or retarget its pull request onto it.',
  )
  expect(renderStack({ ...known, needsRebase: true })).toEndWith(
    'card-model has commits this branch lacks, so it needs a rebase.',
  )
})

test('with everything below merged, the base is the trunk', () => {
  const stack = { ...known.stack!, position: 2, entries: [entry(429, 'card-db', 'MERGED'), entry(431, 'card-api')] }
  expect(renderStack({ ...known, stack })).toContain('Its base is main:')
})

test('said once, and again only when it changes', () => {
  const first = getStackDelta(known, [])
  expect(first?.content).toBe(renderStack(known))
  expect(getStackDelta(known, [announced(first!.content)])).toBeNull()
  expect(getStackDelta({ ...known, needsRebase: true }, [announced(first!.content)])?.content).toContain('needs a rebase')
})

test('a branch in no stack is said only to take back one that was', () => {
  const none: KnownStack = { branch: 'main', stack: null, needsRebase: false }
  expect(getStackDelta(none, [])).toBeNull()
  expect(getStackDelta(none, [announced(renderStack(known))])?.content).toBe(
    'The current branch, main, is not in a stack of pull requests.',
  )
  // Not asked yet: a resumed session keeps what it was told.
  expect(getStackDelta(undefined, [announced(renderStack(known))])).toBeNull()
})
