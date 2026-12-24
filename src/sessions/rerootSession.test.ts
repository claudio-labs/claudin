// Re-root round trip.
//
// rerootSession() mutates process-wide state — process.cwd() plus three
// bootstrap-state fields — and this suite shares one process with every other
// test file, so each test restores exactly what it moved.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getClaudeMdDeltaAttachment } from 'src/agent/attachments/injections.js'
import { getGitStatus, getSystemContext, getUserContext } from 'src/agent/context.js'
import { clearMemoryFileCaches } from 'src/memory/instructions/claudemd.js'
import type { Message } from 'src/shared/types/message.js'
import {
  clearPendingSessionWakeup,
  getOriginalCwd,
  getPendingSessionWakeup,
  getProjectRoot,
  getSessionId,
  getSessionProjectDir,
  setOriginalCwd,
  setPendingSessionWakeup,
  setProjectRoot,
  switchSession,
} from 'src/platform/bootstrap/state.js'
import {
  __resetForTests as resetToolResultCache,
  getCached,
  setCached,
} from 'src/agent/tools/toolResultCache.js'
import { getProjectDir, getTranscriptPath } from 'src/sessions/pure/paths.js'
import {
  enterWorktreeRoot,
  getPreviousSessionDir,
  leaveWorktreeRoot,
  rerootSession,
} from 'src/sessions/rerootSession.js'
import { exitRestoredWorktree, restoreWorktreeForResume } from 'src/sessions/sessionRestore.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { setCwd } from 'src/platform/shell/Shell.js'
import { findGitRoot, getBranch } from 'src/vcs/git/git.js'
import { stopGitFileWatchers } from 'src/vcs/git/gitFilesystem.js'
import {
  getCurrentWorktreeSession,
  restoreWorktreeSession,
  type WorktreeSession,
} from 'src/vcs/git/worktree.js'

let target: string
let restore: () => void

beforeEach(async () => {
  // getProjectDir is memoized by cwd only, so an earlier file that resolved it
  // under another config dir would hand this suite a stale transcript path.
  getProjectDir.cache.clear?.()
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
  }
  target = realpathSync(await mkdtemp(join(tmpdir(), 'reroot-')))
})

afterEach(async () => {
  restore()
  resetToolResultCache()
  await rm(target, { recursive: true, force: true })
})

test('drops tool results that were cached against the old directory', () => {
  // Cache keys are `tool::input` with no cwd component, so a relative-path
  // Glob/Grep/Read would otherwise serve a hit resolved against the old dir.
  resetToolResultCache()
  setCached('Glob', { pattern: '*.md' }, ['README.md'])
  expect(getCached('Glob', { pattern: '*.md' })).toBeDefined()

  rerootSession(target)

  expect(getCached('Glob', { pattern: '*.md' })).toBeUndefined()
})

test('moves the process cwd, the session root and the project identity', () => {
  const before = getCwd()

  const result = rerootSession(target)

  expect(result).toEqual({ previousCwd: before, newCwd: target })
  expect(getCwd()).toBe(target)
  expect(getOriginalCwd()).toBe(target)
  expect(getProjectRoot()).toBe(target)
  expect(realpathSync(process.cwd())).toBe(target)
})

test('pins the transcript so the .jsonl does not follow the move', () => {
  // Without the switchSession pin, getTranscriptPath() re-derives from the
  // new originalCwd and the session's log splits across two project dirs.
  const before = getTranscriptPath()

  rerootSession(target)

  expect(getTranscriptPath()).toBe(before)
})

test('remembers the directory it left, for /cd -', () => {
  const start = getCwd()

  rerootSession(target)
  expect(getPreviousSessionDir()).toBe(start)

  rerootSession(start)
  expect(getPreviousSessionDir()).toBe(target)
  expect(getCwd()).toBe(start)
})

test('a missing target throws and leaves the session where it was', () => {
  const before = {
    cwd: getCwd(),
    originalCwd: getOriginalCwd(),
    projectRoot: getProjectRoot(),
    processCwd: process.cwd(),
  }

  expect(() => rerootSession(join(target, 'nope'))).toThrow(/does not exist/)

  expect(getCwd()).toBe(before.cwd)
  expect(getOriginalCwd()).toBe(before.originalCwd)
  expect(getProjectRoot()).toBe(before.projectRoot)
  expect(process.cwd()).toBe(before.processCwd)
})

// /cd into another project: the model was told the new directory (env_delta)
// and kept the old one's AGENTS.md, rules and memory indexes until a
// compaction, because the delta read a memo nothing cleared (2026-11-11).
test('the instructions of the new directory are announced after the move', async () => {
  const other = realpathSync(await mkdtemp(join(tmpdir(), 'reroot-other-')))
  try {
    await writeFile(join(target, 'AGENTS.md'), 'ALPHA-INSTRUCTIONS\n')
    await writeFile(join(other, 'AGENTS.md'), 'BRAVO-INSTRUCTIONS\n')

    rerootSession(target)
    getUserContext.cache.clear?.()
    const [first] = (await getClaudeMdDeltaAttachment([])) as Array<{ addedContent: string }>
    expect(first?.addedContent).toContain('ALPHA-INSTRUCTIONS')
    const announced = { type: 'attachment', attachment: first } as unknown as Message

    rerootSession(other)
    const [second] = (await getClaudeMdDeltaAttachment([announced])) as Array<{ addedContent: string }>
    expect(second?.addedContent).toContain('BRAVO-INSTRUCTIONS')
    expect(second?.addedContent).not.toContain('ALPHA-INSTRUCTIONS')
  } finally {
    getUserContext.cache.clear?.()
    clearMemoryFileCaches()
    await rm(other, { recursive: true, force: true })
  }
})

test('the git status snapshot is dropped with the directory it described', async () => {
  await getGitStatus()
  await getSystemContext()
  expect(getSystemContext.cache.has(undefined)).toBe(true)

  rerootSession(target)

  expect(getSystemContext.cache.has(undefined)).toBe(false)
  expect(getGitStatus.cache.has(undefined)).toBe(false)
})

// One watcher used to cache the branch, HEAD, remote and default branch of the
// repo it started on, re-reading only when THAT repo's files changed. After a
// /cd the new directory's git status was announced under the old one's branch
// (live, 2026-11-11: "BRAVO, alpha-branch"), and the footer kept it too.
test('the branch is the new directory’s after the move', async () => {
  const other = realpathSync(await mkdtemp(join(tmpdir(), 'reroot-other-')))
  try {
    spawnSync('git', ['init', '-q', '-b', 'alpha-branch'], { cwd: target })
    spawnSync('git', ['init', '-q', '-b', 'bravo-branch'], { cwd: other })

    rerootSession(target)
    expect(await getBranch()).toBe('alpha-branch')

    rerootSession(other)
    expect(await getBranch()).toBe('bravo-branch')
  } finally {
    // Not left on a directory this test deletes.
    stopGitFileWatchers()
    await rm(other, { recursive: true, force: true })
  }
})

describe('worktrees', () => {
  let repo: string
  let session: WorktreeSession

  function git(cwd: string, ...args: string[]): void {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  }

  beforeEach(async () => {
    repo = join(target, 'repo')
    git(target, 'init', '-q', '-b', 'main', repo)
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
    await mkdir(join(repo, 'packages'))
    session = {
      originalCwd: repo,
      worktreePath: join(repo, '.claudin', 'worktrees', 'feature'),
      worktreeName: 'feature',
      worktreeBranch: 'feature-branch',
      sessionId: getSessionId(),
      attached: true,
    }
    rerootSession(repo)
    // As at startup: the transcript's directory follows the session root.
    switchSession(getSessionId(), null)
  })

  afterEach(() => {
    restoreWorktreeSession(null)
    stopGitFileWatchers()
  })

  function addWorktree(): void {
    git(repo, 'worktree', 'add', '-q', '-b', 'feature-branch', session.worktreePath)
  }

  test('entering moves the session, not the project, and keeps the transcript in place', () => {
    addWorktree()
    const transcript = getTranscriptPath()

    enterWorktreeRoot(session)

    expect(getCwd()).toBe(session.worktreePath)
    expect(getOriginalCwd()).toBe(session.worktreePath)
    expect(realpathSync(process.cwd())).toBe(session.worktreePath)
    expect(getProjectRoot()).toBe(repo)
    expect(getCurrentWorktreeSession()).toBe(session)
    expect(getTranscriptPath()).toBe(transcript)
  })

  // The move happens in the middle of a turn of the same conversation.
  test('entering is not a session switch: a pending /loop wakeup survives', () => {
    addWorktree()
    const wakeup = { prompt: 'again', dueAt: 1 } as unknown as Parameters<typeof setPendingSessionWakeup>[0]
    setPendingSessionWakeup(wakeup)

    enterWorktreeRoot(session)

    expect(getPendingSessionWakeup()).toBe(wakeup)
    clearPendingSessionWakeup()
  })

  test('the shell can stand below the root of the worktree it entered', async () => {
    addWorktree()
    const below = join(session.worktreePath, 'ai')
    await mkdir(below)

    enterWorktreeRoot(session, below)

    expect(getCwd()).toBe(below)
    expect(getOriginalCwd()).toBe(session.worktreePath)
  })

  // Asked about before `git worktree add` ran, the path was remembered as part
  // of the main checkout, and the branch read there was `main`.
  test('the branch is the worktree’s, there and back', async () => {
    findGitRoot(session.worktreePath)
    expect(await getBranch()).toBe('main')
    addWorktree()

    enterWorktreeRoot(session)
    expect(await getBranch()).toBe('feature-branch')

    leaveWorktreeRoot(repo)
    expect(await getBranch()).toBe('main')
    expect(getCurrentWorktreeSession()).toBeNull()
  })

  // The directory change alone re-announces the snapshot, so one kept from
  // the main checkout reached the model as the worktree's.
  test('the git status snapshot is taken again on the way in and on the way out', async () => {
    addWorktree()
    await getSystemContext()
    enterWorktreeRoot(session)
    expect(getGitStatus.cache.has(undefined)).toBe(false)
    expect(getSystemContext.cache.has(undefined)).toBe(false)

    await getSystemContext()
    leaveWorktreeRoot(repo)
    expect(getGitStatus.cache.has(undefined)).toBe(false)
    expect(getSystemContext.cache.has(undefined)).toBe(false)
  })

  // What a Bash `cd` does: only the shell's directory moves.
  test('the branch follows a bare cd between two checkouts', async () => {
    addWorktree()
    expect(await getBranch()).toBe('main')
    setCwd(session.worktreePath)
    expect(await getBranch()).toBe('feature-branch')
    setCwd(join(repo, 'packages'))
    expect(await getBranch()).toBe('main')
  })

  test('a worktree that is gone throws and moves nothing', () => {
    expect(() => enterWorktreeRoot(session)).toThrow(/does not exist/)
    expect(getCwd()).toBe(repo)
    expect(getOriginalCwd()).toBe(repo)
    expect(getCurrentWorktreeSession()).toBeNull()
  })

  test('--resume goes back into the worktree, and says so when it is gone', () => {
    expect(restoreWorktreeForResume(session)).toBe(
      `This session worked in the worktree feature (branch feature-branch), which is gone. It resumes in ${repo}.`,
    )
    expect(getCwd()).toBe(repo)
    addWorktree()
    expect(restoreWorktreeForResume(session)).toBeUndefined()
    expect(getCwd()).toBe(session.worktreePath)
    exitRestoredWorktree()
    expect(getCwd()).toBe(repo)
    expect(getCurrentWorktreeSession()).toBeNull()
  })

  test('leaving for a directory that is gone still ends the worktree session', () => {
    addWorktree()
    enterWorktreeRoot(session)
    expect(() => leaveWorktreeRoot(join(target, 'nope'))).toThrow(/does not exist/)
    expect(getCurrentWorktreeSession()).toBeNull()
  })
})
