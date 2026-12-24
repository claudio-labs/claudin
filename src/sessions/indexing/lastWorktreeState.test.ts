import { expect, test } from 'bun:test'

import { extractLastWorktreeState } from 'src/sessions/indexing/liteMetadata.js'

const session = {
  originalCwd: '/repo',
  worktreePath: '/repo/.claudin/worktrees/feature',
  worktreeName: 'feature',
  sessionId: 's',
}
const state = (worktreeSession: unknown): string =>
  JSON.stringify({ type: 'worktree-state', worktreeSession, sessionId: 's' })
const message = (text: string): string => JSON.stringify({ type: 'user', message: { content: text }, cwd: '/repo' })

test('the last entry wins: in a worktree, out of it, in another', () => {
  expect(extractLastWorktreeState([state(session), message('hi')].join('\n'))).toEqual(session)
  expect(extractLastWorktreeState([state(session), state(null)].join('\n'))).toBeNull()
  expect(extractLastWorktreeState([state(null), state({ ...session, worktreeName: 'b' }), ''].join('\n'))).toMatchObject({
    worktreeName: 'b',
  })
})

test('no entry, one cut by the head of the window, and a message that quotes one', () => {
  expect(extractLastWorktreeState(message('hi'))).toBeUndefined()
  expect(extractLastWorktreeState(`ession":null,"type":"worktree-state"}\n${message('hi')}`)).toBeUndefined()
  expect(extractLastWorktreeState(message(state(session)))).toBeUndefined()
})
