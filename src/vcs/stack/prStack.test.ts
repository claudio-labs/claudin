import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { setCwdState } from 'src/platform/bootstrap/state.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import {
  fetchBranchStacks,
  fetchPrStack,
  getKnownStack,
  mapStackJson,
  needsRebase,
  parentEntry,
  type PrStack,
  setKnownStack,
  type StackEntry,
} from 'src/vcs/stack/prStack.js'

// The answer for github/gh-stack#579, as GitHub gave it on 2026-12-23, with
// the fields the query has asked for since (title, url).
const RESPONSE = {
  data: {
    repository: {
      pullRequest: {
        stackEntry: { position: 2 },
        stack: {
          number: 580,
          size: 2,
          baseRefName: 'main',
          entries: {
            nodes: [
              {
                position: 1,
                pullRequest: {
                  number: 578,
                  state: 'MERGED',
                  isDraft: false,
                  headRefName: 'skarim/test-improvements',
                  title: 'Test improvements',
                  url: 'https://github.com/github/gh-stack/pull/578',
                },
              },
              {
                position: 2,
                pullRequest: {
                  number: 579,
                  state: 'OPEN',
                  isDraft: true,
                  headRefName: 'skarim/worktree-probe-optimizations',
                  title: 'Worktree probe',
                  url: 'https://github.com/github/gh-stack/pull/579',
                },
              },
            ],
          },
        },
      },
    },
  },
}

function entry(number: number, branch: string, state: StackEntry['state'] = 'OPEN'): StackEntry {
  return { number, branch, state, isDraft: false, title: '', url: '' }
}

function stackOf(position: number, ...entries: StackEntry[]): PrStack {
  return { number: 1, trunk: 'main', position, size: entries.length, entries }
}

describe('mapStackJson', () => {
  test('a stack, bottom first', () => {
    expect(mapStackJson(RESPONSE)).toEqual({
      number: 580,
      trunk: 'main',
      position: 2,
      size: 2,
      entries: [
        {
          number: 578,
          branch: 'skarim/test-improvements',
          state: 'MERGED',
          isDraft: false,
          title: 'Test improvements',
          url: 'https://github.com/github/gh-stack/pull/578',
        },
        {
          number: 579,
          branch: 'skarim/worktree-probe-optimizations',
          state: 'OPEN',
          isDraft: true,
          title: 'Worktree probe',
          url: 'https://github.com/github/gh-stack/pull/579',
        },
      ],
    })
  })

  test('nodes out of order come back in it', () => {
    const shuffled = structuredClone(RESPONSE)
    shuffled.data.repository.pullRequest.stack.entries.nodes.reverse()
    expect(mapStackJson(shuffled)?.entries.map(e => e.number)).toEqual([578, 579])
  })

  test('a PR in no stack, no such PR, and an error body', () => {
    expect(mapStackJson({ data: { repository: { pullRequest: { stackEntry: null, stack: null } } } })).toBeNull()
    expect(mapStackJson({ data: { repository: { pullRequest: null } } })).toBeNull()
    expect(mapStackJson({})).toBeNull()
  })
})

// Through the real spawn: the first query had newlines in it, which
// execFileNoThrow refuses, and every test of the mapping alone was green.
describe.skipIf(process.platform === 'win32')('through a `gh` on PATH', () => {
  let bin: string
  let savedPath: string | undefined

  beforeEach(() => {
    savedPath = process.env.PATH
    bin = realpathSync(mkdtempSync(join(tmpdir(), 'stack-gh-')))
    process.env.PATH = `${bin}${delimiter}${savedPath}`
  })
  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    rmSync(bin, { recursive: true, force: true })
  })

  function fakeGh(script: string): void {
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${bin}/args"\n${script}\n`)
    chmodSync(join(bin, 'gh'), 0o755)
  }

  test('asks the host and the repository the PR is in', async () => {
    writeFileSync(join(bin, 'answer.json'), JSON.stringify(RESPONSE))
    fakeGh(`cat "${bin}/answer.json"`)
    expect((await fetchPrStack('https://ghe.example.com/github/gh-stack/pull/579'))?.position).toBe(2)
    const args = readFileSync(join(bin, 'args'), 'utf8').split('\n')
    expect(args.slice(0, 4)).toEqual(['api', 'graphql', '--hostname', 'ghe.example.com'])
    expect(args).toContain('owner=github')
    expect(args).toContain('name=gh-stack')
    expect(args).toContain('number=579')
  })

  test('no answer is not "no stack"; a host without stacks is asked once', async () => {
    fakeGh('exit 1')
    expect(await fetchPrStack('https://github.com/o/r/pull/1')).toBeUndefined()
    fakeGh(`echo '{"errors":[{"message":"Field '"'"'stack'"'"' doesn'"'"'t exist on type '"'"'PullRequest'"'"'"}]}'; exit 1`)
    expect(await fetchPrStack('https://old.example.com/o/r/pull/1')).toBeNull()
    fakeGh('exit 1')
    expect(await fetchPrStack('https://old.example.com/o/r/pull/2')).toBeNull()
  })

  test('a URL that is no GitHub pull request asks nothing', async () => {
    fakeGh('exit 1')
    expect(await fetchPrStack('https://gitlab.com/o/r/-/merge_requests/1')).toBeNull()
    expect(existsSync(join(bin, 'args'))).toBe(false)
  })

  test('the stack of each branch, in one request for this repository', async () => {
    const nodes = [
      { headRefName: 'api', stack: { number: 7 } },
      { headRefName: 'model', stack: { number: 7 } },
      { headRefName: 'docs', stack: null },
      null,
      // An older pull request from a branch of the same name.
      { headRefName: 'api', stack: { number: 3 } },
      // Reused since by a pull request in no stack.
      { headRefName: 'docs', stack: { number: 2 } },
    ]
    writeFileSync(join(bin, 'answer.json'), JSON.stringify({ data: { repository: { pullRequests: { nodes } } } }))
    fakeGh(`cat "${bin}/answer.json"`)
    expect([...(await fetchBranchStacks())]).toEqual([['api', 7], ['model', 7]])
    const args = readFileSync(join(bin, 'args'), 'utf8').split('\n')
    expect(args.filter(arg => arg === 'graphql')).toHaveLength(1)
    expect(args).toContain('owner={owner}')
    expect(args).toContain('name={repo}')
  })

  test('no stacks when gh fails or answers something else', async () => {
    fakeGh('exit 1')
    expect((await fetchBranchStacks()).size).toBe(0)
    fakeGh('echo not json')
    expect((await fetchBranchStacks()).size).toBe(0)
  })
})

test('the parent is the nearest open branch below', () => {
  const [a, b, c] = [entry(1, 'a'), entry(2, 'b', 'MERGED'), entry(3, 'c')]
  expect(parentEntry(stackOf(3, a, b, c))).toBe(a)
  expect(parentEntry(stackOf(1, a, b, c))).toBeNull()
  // What was below has merged: it sits on the trunk now.
  expect(parentEntry(stackOf(2, b, c))).toBeNull()
})

test('what is known is known of one branch', () => {
  const known = { branch: 'a', stack: null, needsRebase: false }
  setKnownStack(known)
  expect(getKnownStack('a')).toBe(known)
  expect(getKnownStack('b')).toBeUndefined()
  setKnownStack(null)
  expect(getKnownStack('a')).toBeUndefined()
})

describe('needsRebase, on a real repository', () => {
  let repo: string
  let savedCwd: string

  function git(...args: string[]): void {
    const result = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  }

  beforeEach(() => {
    savedCwd = getCwd()
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'stack-')))
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    git('checkout', '-q', '-b', 'model')
    git('commit', '-q', '--allow-empty', '-m', 'model')
    git('checkout', '-q', '-b', 'api')
    git('commit', '-q', '--allow-empty', '-m', 'api')
    setCwdState(repo)
  })
  afterEach(() => {
    setCwdState(savedCwd)
    rmSync(repo, { recursive: true, force: true })
  })

  const stack = stackOf(2, entry(1, 'model'), entry(2, 'api'))

  test('only once the branch below has a commit this one lacks', async () => {
    expect(await needsRebase(stack)).toBe(false)
    git('checkout', '-q', 'model')
    git('commit', '-q', '--allow-empty', '-m', 'review fix')
    git('checkout', '-q', 'api')
    expect(await needsRebase(stack)).toBe(true)
  })

  test('the remote branch stands in for one that is not here', async () => {
    git('update-ref', 'refs/remotes/origin/other', 'main')
    expect(await needsRebase(stackOf(2, entry(1, 'other'), entry(2, 'api')))).toBe(false)
    expect(await needsRebase(stackOf(2, entry(1, 'nowhere'), entry(2, 'api')))).toBe(false)
  })

  test('never at the bottom, however far the trunk moved', async () => {
    git('checkout', '-q', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'someone else')
    git('checkout', '-q', 'model')
    expect(await needsRebase(stackOf(1, entry(1, 'model'), entry(2, 'api')))).toBe(false)
  })
})
