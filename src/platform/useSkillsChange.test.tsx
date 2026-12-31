// The commands the REPL offers follow the directory the session works in.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { Command } from 'src/commands/commands.js'
import { clearCommandsCache } from 'src/commands/commands.js'
import { getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { useSkillsChange } from 'src/platform/useSkillsChange.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
import { type Checkouts, makeCheckouts, writeFiles } from 'src/vcs/git/__testutils__/checkouts.js'

const saved = { cwd: getOriginalCwd(), projectRoot: getProjectRoot(), config: process.env.CLAUDIN_CONFIG_DIR }
let repo: Checkouts
let worktree: string
let received: string[][]

function Probe(): null {
  useSkillsChange(report)
  return null
}

function report(commands: Command[]): void {
  received.push(commands.map(c => c.name).filter(name => name.startsWith('zz-')))
}

beforeEach(() => {
  repo = makeCheckouts({ '.claudin/skills/zz-main/SKILL.md': 'Main.\n' })
  process.env.CLAUDIN_CONFIG_DIR = join(repo.base, 'config')
  worktree = repo.addWorktree('feature')
  writeFiles(worktree, { '.claudin/skills/zz-branch/SKILL.md': 'Branch.\n' })
  setProjectRoot(repo.main)
  setOriginalCwd(repo.main)
  clearCommandsCache()
  received = []
})

afterEach(() => {
  setProjectRoot(saved.projectRoot)
  setOriginalCwd(saved.cwd)
  if (saved.config === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = saved.config
  clearCommandsCache()
  repo.remove()
})

test('they are read again, from the worktree, when the session enters one', async () => {
  const { cleanup } = await mountHook(<Probe />)
  try {
    // Started where it works, it already has them.
    await Bun.sleep(20)
    expect(received).toEqual([])

    setOriginalCwd(worktree)
    skillChangeDetector.followSession()
    await waitForCondition(() => received.length > 0)
    expect(received).toEqual([['zz-branch', 'zz-main']])
  } finally {
    await cleanup()
  }
})

test('two moves in a row end with the commands of the last', async () => {
  const { cleanup } = await mountHook(<Probe />)
  try {
    setOriginalCwd(worktree)
    skillChangeDetector.followSession()
    // The first one's commands are being read.
    await Promise.resolve()
    setOriginalCwd(repo.main)
    skillChangeDetector.followSession()
    await waitForCondition(() => received.length > 0)
    await Bun.sleep(100)
    expect(received).toEqual([['zz-main']])
  } finally {
    await cleanup()
  }
})

test('a session resumed in its worktree starts with the worktree’s', async () => {
  setOriginalCwd(worktree)
  const { cleanup } = await mountHook(<Probe />)
  try {
    await waitForCondition(() => received.length > 0)
    expect(received).toEqual([['zz-branch', 'zz-main']])
  } finally {
    await cleanup()
  }
})
