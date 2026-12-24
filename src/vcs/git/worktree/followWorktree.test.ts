import { describe, expect, test } from 'bun:test'

import {
  type Checkout,
  decideWorktreeFollow,
  type WorktreeFollow,
} from 'src/vcs/git/worktree/followWorktree.js'

const REPO = '/repo'
const WT = '/repo/.claudin/worktrees/feature'
const OTHER = '/elsewhere/hotfix'
const AGENT = '/repo/.claudin/worktrees/agent-a1b2c3d4'

const checkouts: Checkout[] = [
  { root: WT, repo: REPO },
  { root: AGENT, repo: REPO },
  { root: OTHER, repo: REPO },
  { root: '/repo/vendor/lib', repo: '/repo/vendor/lib' },
  { root: '/another', repo: '/another' },
  { root: REPO, repo: REPO },
]

function locate(dir: string): Checkout | null {
  return checkouts.find(c => dir === c.root || dir.startsWith(`${c.root}/`)) ?? null
}

/** A session in the main checkout, unless `worktree` says it entered one. */
function decide(
  before: string,
  after: string,
  { worktree, root }: { worktree?: string; root?: string } = {},
): WorktreeFollow {
  return decideWorktreeFollow({
    before,
    after,
    sessionRoot: root ?? worktree ?? REPO,
    inWorktree: worktree !== undefined,
    locate,
  })
}

describe('a session in the main checkout', () => {
  test.each([
    ['its own worktrees dir', WT],
    ['below its root', `${WT}/ai`],
  ])('follows a cd into a worktree: %s', (_, after) => {
    expect(decide(REPO, after)).toEqual({ kind: 'adopt', worktreePath: WT })
  })

  test('follows one outside the repo directory', () => {
    expect(decide(REPO, OTHER)).toEqual({ kind: 'adopt', worktreePath: OTHER })
  })

  // Started in a subdirectory, the repo's worktrees are outside its root.
  test('follows from a subdirectory it was started in', () => {
    expect(decide('/repo/ai', WT, { root: '/repo/ai' })).toEqual({ kind: 'adopt', worktreePath: WT })
  })

  test.each([
    ['a subdirectory', '/repo/src'],
    ['a worktree an agent made for itself', AGENT],
    ['a submodule', '/repo/vendor/lib'],
    ['another repository', '/another'],
    ['no repository', '/tmp/x'],
    ['the directory it was in', REPO],
  ])('does not follow into %s', (_, after) => {
    expect(decide(REPO, after)).toEqual({ kind: 'stay' })
  })
})

describe('a session in a worktree', () => {
  test('is put back where it stood after a cd to the main checkout', () => {
    expect(decide(`${WT}/ai`, REPO, { worktree: WT })).toEqual({ kind: 'return', to: `${WT}/ai` })
    expect(decide(WT, '/repo/src', { worktree: WT })).toEqual({ kind: 'return', to: WT })
  })

  // Found there with no cd of its own: a tool that moved it failed half way.
  test('is put back at the root when the command started outside it', () => {
    expect(decide(REPO, REPO, { worktree: WT })).toEqual({ kind: 'return', to: WT })
  })

  test('is not taken into a worktree an agent made for itself', () => {
    expect(decide(WT, AGENT, { worktree: WT })).toEqual({ kind: 'return', to: WT })
  })

  test('moves on to another worktree', () => {
    expect(decide(WT, `${OTHER}/src`, { worktree: WT })).toEqual({ kind: 'adopt', worktreePath: OTHER })
  })

  test.each([
    ['inside it', `${WT}/src`],
    ['to another repository', '/another'],
  ])('is left alone %s', (_, after) => {
    expect(decide(WT, after, { worktree: WT })).toEqual({ kind: 'stay' })
  })
})

// `claudin` started inside a worktree the user made: no worktree session, and
// the main checkout is outside its root, where the project rule resets it.
test('a session started inside a worktree follows into another and never adopts its own', () => {
  expect(decide(WT, `${WT}/src`, { root: WT })).toEqual({ kind: 'stay' })
  expect(decide(WT, REPO, { root: WT })).toEqual({ kind: 'stay' })
  expect(decide(WT, OTHER, { root: WT })).toEqual({ kind: 'adopt', worktreePath: OTHER })
})
