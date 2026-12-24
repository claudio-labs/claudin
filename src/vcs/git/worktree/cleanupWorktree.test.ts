// What cleanupWorktree must leave on disk: a worktree whose WorktreeRemove
// hook ran and failed, and one the session did not create.
import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { clearRegisteredHooks, registerHookCallbacks } from 'src/platform/bootstrap/state.js'
import { useIsolatedHooksConfig } from 'src/platform/lifecycleHooks/__testutils__/isolatedHooksConfig.js'
import { cleanupWorktree, getCurrentWorktreeSession, restoreWorktreeSession } from 'src/vcs/git/worktree.js'

useIsolatedHooksConfig()

const dirs: string[] = []
const processCwd = process.cwd()
afterEach(() => {
  process.chdir(processCwd)
  clearRegisteredHooks()
  restoreWorktreeSession(null)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wt-hook-')))
  dirs.push(dir)
  return dir
}

test("the hooks that run here are only the test's: the user settings are an empty temp dir", () => {
  expect(process.env.CLAUDIN_CONFIG_DIR).toContain(join(tmpdir(), 'hooks-config-'))
})

test('a failing WorktreeRemove hook leaves the worktree, and cleanup says so', async () => {
  const worktree = tempDir()
  registerHookCallbacks({
    WorktreeRemove: [
      {
        matcher: '',
        hooks: [{ type: 'command', command: 'echo "remove refused" >&2; exit 3' }],
        pluginRoot: tempDir(),
        pluginName: 'wt-probe',
      },
    ] as never,
  })
  restoreWorktreeSession({
    originalCwd: tempDir(),
    worktreePath: worktree,
    worktreeName: 'hooked',
    sessionId: 'sess-test',
    hookBased: true,
  })
  const cleanup = await cleanupWorktree()
  expect(existsSync(worktree)).toBe(true)
  expect(cleanup.removed).toBe(false)
  expect(cleanup.removeError).toContain('remove refused')
})

// Leaving the CLI from a clean attached worktree reached this with no question
// asked, and it ran `worktree remove --force` and `branch -D`.
test('a worktree the session only entered survives cleanup, branch included', async () => {
  const repo = tempDir()
  const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  git('init', '-b', 'main')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init')
  const worktree = join(tempDir(), 'wt')
  git('worktree', 'add', '-b', 'mine', worktree)
  restoreWorktreeSession({
    originalCwd: repo,
    worktreePath: worktree,
    worktreeName: 'wt',
    worktreeBranch: 'mine',
    sessionId: 'sess-test',
    attached: true,
  })

  const cleanup = await cleanupWorktree()

  expect(cleanup).toMatchObject({ removed: false, branch: 'none' })
  expect(existsSync(worktree)).toBe(true)
  expect(git('branch', '--list', 'mine').stdout).toContain('mine')
  expect(getCurrentWorktreeSession()).toBeNull()
})
