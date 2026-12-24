// A `gh` on PATH that answers as gh-stack v0.1.1 did in a real repository on
// 2026-12-23: exit 3 on a conflict, the reason on the last line otherwise.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { setCwdState } from 'src/platform/bootstrap/state.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { checkOutBranch, lastLine, runStackAction, STACK_ACTIONS } from 'src/vcs/stack/runStackAction.js'
import { readStack } from 'src/vcs/stack/stackView.js'

const [REBASE, SYNC, SUBMIT] = STACK_ACTIONS
let dir: string
let repo: string
let savedCwd: string
let savedPath: string | undefined

beforeEach(() => {
  savedCwd = getCwd()
  savedPath = process.env.PATH
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stack-action-')))
  repo = join(dir, 'repo')
  mkdirSync(join(dir, 'bin'))
  spawnSync('git', ['init', '-q', '-b', 'main', repo])
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo })
  spawnSync('git', ['branch', 'api'], { cwd: repo })
  process.env.PATH = `${join(dir, 'bin')}${delimiter}${savedPath}`
  setCwdState(repo)
})
afterEach(() => {
  setCwdState(savedCwd)
  if (savedPath === undefined) delete process.env.PATH
  else process.env.PATH = savedPath
  rmSync(dir, { recursive: true, force: true })
})

function fakeGh(script: string): void {
  const path = join(dir, 'bin', 'gh')
  writeFileSync(path, `#!/bin/sh\necho "$PWD: $*" >> "${dir}/calls"\n${script}\n`)
  chmodSync(path, 0o755)
}
const calls = (): string[] => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')
const branch = (): string => spawnSync('git', ['branch', '--show-current'], { cwd: repo, encoding: 'utf8' }).stdout.trim()

describe.skipIf(process.platform === 'win32')('through gh', () => {
  test('each action runs its command in the checkout the session is in', async () => {
    fakeGh('echo "✓ Stack synced"')
    for (const action of [REBASE!, SYNC!, SUBMIT!]) {
      expect(await runStackAction(action)).toEqual({ kind: 'done', output: '✓ Stack synced' })
    }
    expect(calls()).toEqual([`${repo}: stack rebase`, `${repo}: stack sync`, `${repo}: stack submit --auto`])
  })

  test('a conflict is its own result, with what gh said about it', async () => {
    fakeGh('echo "⚠ Rebasing api onto model — conflict" >&2; exit 3')
    expect(await runStackAction(REBASE!)).toEqual({
      kind: 'conflict',
      output: '⚠ Rebasing api onto model — conflict',
    })
  })

  test('any other failure throws its last line', async () => {
    fakeGh('echo "Checking stack state..."; echo "⚠ Stacked PRs are not enabled for this repository" >&2; exit 9')
    await expect(runStackAction(SUBMIT!)).rejects.toThrow('⚠ Stacked PRs are not enabled for this repository')
  })

  test('a branch tracked here is a git switch; one only on GitHub goes through the extension', async () => {
    fakeGh('exit 0')
    const api = { name: 'api', current: false, state: 'open', needsRebase: false, pr: { number: 431, url: '' } } as const
    await checkOutBranch(api, true)
    expect(branch()).toBe('api')
    await checkOutBranch({ ...api, name: 'ui' }, false)
    expect(calls()).toEqual([`${repo}: stack checkout 431`])
    await expect(checkOutBranch({ ...api, name: 'nowhere' }, true)).rejects.toThrow(/invalid reference: nowhere/)
  })

  test('reading: a tracked stack, a rebase under way, no stack, no extension', async () => {
    fakeGh('echo \'{"trunk":"main","branches":[{"name":"api","isCurrent":true}]}\'')
    expect(await readStack()).toMatchObject({ stack: { trunk: 'main', tracked: true, branches: [{ name: 'api', current: true }] } })

    fakeGh('echo "✗ failed to get current branch: not on any branch" >&2')
    await expect(readStack()).rejects.toThrow('not on any branch')

    fakeGh('echo "✗ current branch is not part of a stack" >&2; exit 2')
    expect(await readStack()).toEqual({ stack: null, missing: false })

    fakeGh('echo "unknown command \\"stack\\" for \\"gh\\"" >&2; exit 1')
    expect(await readStack()).toEqual({ stack: null, missing: true })
  })
})

test('the last line that says something', () => {
  expect(lastLine('✓ Fetched\n✓ Branches synced\n\n')).toBe('✓ Branches synced')
  expect(lastLine('')).toBe('')
})
