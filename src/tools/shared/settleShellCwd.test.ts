// The session follows its shell into a worktree, through the real Bash and Git
// tools on a real repository: what a model types is the whole input.
//
// Like rerootSession.test.ts, it moves process-wide state and puts it back.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { allWorkingDirectories } from 'src/permissions/filePermissions.js'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
  getSessionProjectDir,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { getTranscriptPath } from 'src/sessions/pure/paths.js'
import { rerootSession } from 'src/sessions/rerootSession.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { getBranch } from 'src/vcs/git/git.js'
import { stopGitFileWatchers } from 'src/vcs/git/gitFilesystem.js'
import { getCurrentWorktreeSession, restoreWorktreeSession } from 'src/vcs/git/worktree.js'

let dir: string
let repo: string
let worktree: string
let restore: () => void

beforeEach(() => {
  const processCwd = process.cwd()
  const cwd = getCwd()
  const originalCwd = getOriginalCwd()
  const projectRoot = getProjectRoot()
  const sessionId = getSessionId()
  const sessionProjectDir = getSessionProjectDir()
  restore = () => {
    process.chdir(processCwd)
    setCwd(cwd)
    setOriginalCwd(originalCwd)
    setProjectRoot(projectRoot)
    switchSession(sessionId, sessionProjectDir)
    restoreWorktreeSession(null)
    stopGitFileWatchers()
  }
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'settle-')))
  repo = join(dir, 'repo')
  worktree = join(repo, '.claudin', 'worktrees', 'feature')
  mkdirSync(join(repo, 'src'), { recursive: true })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
  rerootSession(repo)
  // As at startup: the transcript's directory follows the session root.
  switchSession(sessionId, null)
})

afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

function git(...args: string[]): void {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
}

let calls = 0

function context(agentId?: string): ToolUseContext {
  let state = getDefaultAppState()
  return {
    abortController: new AbortController(),
    getAppState: () => state,
    setAppState: (f: (prev: AppState) => AppState) => {
      state = f(state)
    },
    toolUseId: `toolu_settle_${++calls}`,
    options: {},
    ...(agentId !== undefined && { agentId }),
  } as unknown as ToolUseContext
}

async function bash(command: string, agentId?: string): Promise<{ stdout: string; notice: string }> {
  const { data } = await BashTool.call({ command }, context(agentId))
  return { stdout: data.stdout.trim(), notice: data.stderr.trim() }
}

const workingDirs = () => [...allWorkingDirectories(getDefaultAppState().toolPermissionContext)]

test('a cd into a worktree the model just made moves the session into it', async () => {
  const transcript = getTranscriptPath()

  const { notice } = await bash('git worktree add -q -b feature .claudin/worktrees/feature && cd .claudin/worktrees/feature')

  expect(notice).toBe('')
  expect(getCurrentWorktreeSession()).toMatchObject({
    worktreePath: worktree,
    worktreeName: 'feature',
    worktreeBranch: 'feature',
    originalBranch: 'main',
    originalCwd: repo,
    attached: true,
  })
  expect(getOriginalCwd()).toBe(worktree)
  expect(getProjectRoot()).toBe(repo)
  expect(getTranscriptPath()).toBe(transcript)
  expect(await getBranch()).toBe('feature')
  // The directory the user started in stays one they granted.
  expect(workingDirs()).toEqual([worktree, repo])
})

// The bug: this cd was for good, and the rest of the session edited `main`.
test('a cd to the main checkout lasts one command', async () => {
  await bash('git worktree add -q -b feature .claudin/worktrees/feature && mkdir -p .claudin/worktrees/feature/ai')
  await bash(`cd ${worktree}/ai`)
  expect(getCwd()).toBe(join(worktree, 'ai'))
  expect(getOriginalCwd()).toBe(worktree)

  const { stdout, notice } = await bash(`cd ${repo} && pwd`)

  expect(stdout).toBe(repo)
  expect(notice).toBe(
    `Shell cwd was reset to ${worktree}/ai: this session works in the worktree feature. To leave it, call ExitWorktree({"action": "keep"})`,
  )
  expect((await bash('pwd')).stdout).toBe(join(worktree, 'ai'))
})

test('a worktree outside the repository is followed too, and then another one', async () => {
  await bash(`git worktree add -q -b hotfix ${dir}/hotfix && cd ${dir}/hotfix`)
  expect(getOriginalCwd()).toBe(join(dir, 'hotfix'))

  await bash(`git worktree add -q -b feature ${worktree} && cd ${worktree}`)

  // Leaving goes back to where the session started, not to the one between.
  expect(getCurrentWorktreeSession()).toMatchObject({ worktreePath: worktree, originalCwd: repo })
  expect(workingDirs()).toEqual([worktree, repo])
})

test('removing the worktree gives the session its first directory back', async () => {
  await bash('git worktree add -q -b feature .claudin/worktrees/feature && cd .claudin/worktrees/feature')

  const { notice } = await bash(`cd ${repo} && git worktree remove feature`)

  expect(notice).toBe(`Shell cwd was reset to ${repo}: the worktree feature is gone, and the session left it`)
  expect(getCurrentWorktreeSession()).toBeNull()
  expect(getOriginalCwd()).toBe(repo)
  expect(await getBranch()).toBe('main')
})

test('the Git tool removing it does the same', async () => {
  await bash('git worktree add -q -b feature .claudin/worktrees/feature && cd .claudin/worktrees/feature')

  await GitTool.call({ commands: ['git worktree remove feature'], cwd: repo }, context(), undefined as never, undefined as never)

  expect(existsSync(worktree)).toBe(false)
  expect(getCurrentWorktreeSession()).toBeNull()
  expect((await bash('pwd')).stdout).toBe(repo)
})

// Deleted from another terminal: the shell has no directory to start in.
test('a worktree deleted from outside fails one command, not the session', async () => {
  await bash('git worktree add -q -b feature .claudin/worktrees/feature && cd .claudin/worktrees/feature')
  rmSync(worktree, { recursive: true, force: true })

  await expect(bash('pwd')).rejects.toThrow(
    `The command did not run.\nShell cwd was reset to ${repo}: the worktree feature is gone, and the session left it`,
  )
  expect((await bash('pwd')).stdout).toBe(repo)
})

test('local settings go along, unless the worktree has its own', async () => {
  const local = join('.claudin', 'settings.local.json')
  mkdirSync(join(repo, '.claudin'))
  writeFileSync(join(repo, local), '{"from":"main"}')
  await bash(`git worktree add -q -b one ${dir}/one && cd ${dir}/one`)
  expect(readFileSync(join(dir, 'one', local), 'utf8')).toBe('{"from":"main"}')

  await bash(`git worktree add -q -b two ${dir}/two && mkdir ${dir}/two/.claudin && echo own > ${dir}/two/${local}`)
  await bash(`cd ${dir}/two`)
  expect(readFileSync(join(dir, 'two', local), 'utf8')).toBe('own\n')
})

test('a sub-agent’s cd moves nothing', async () => {
  git('worktree', 'add', '-q', '-b', 'feature', worktree)

  await bash(`cd ${worktree}`, 'a1234567')

  expect(getCurrentWorktreeSession()).toBeNull()
  expect(getCwd()).toBe(repo)
})

test('out of the project is still out of the project', async () => {
  const { notice } = await bash(`cd ${dir}`)
  expect(notice).toBe(`Shell cwd was reset to ${repo}`)
  expect(getCwd()).toBe(repo)
})

test('CLAUDIN_BASH_MAINTAIN_PROJECT_WORKING_DIR keeps the shell home, worktree or not', async () => {
  git('worktree', 'add', '-q', '-b', 'feature', worktree)
  const saved = process.env.CLAUDIN_BASH_MAINTAIN_PROJECT_WORKING_DIR
  process.env.CLAUDIN_BASH_MAINTAIN_PROJECT_WORKING_DIR = '1'
  try {
    expect((await bash(`cd ${worktree}`)).notice).toBe('')
    expect(getCwd()).toBe(repo)
    expect(getCurrentWorktreeSession()).toBeNull()
  } finally {
    if (saved === undefined) delete process.env.CLAUDIN_BASH_MAINTAIN_PROJECT_WORKING_DIR
    else process.env.CLAUDIN_BASH_MAINTAIN_PROJECT_WORKING_DIR = saved
  }
})
