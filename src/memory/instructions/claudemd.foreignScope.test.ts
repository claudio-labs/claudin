/**
 * Other agents' instruction files stay inside the project.
 *
 * 1. `.gemini/settings.json` `context.fileName` comes from the repo, so a
 *    `../outside/secret.txt` there must not make Claudin load a file outside
 *    it as Project instructions (opencodeInstructions.ts refuses the same).
 * 2. getMemoryFiles walks cwd → `/`, so it passes through $HOME, where
 *    `.claude/CLAUDE.md` and `.claude/rules/` are Claude Code's USER (global)
 *    memory, which stays /import's business.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import * as os from 'os'
import { dirname, join, sep } from 'path'

import {
  clearMemoryFileCaches,
  getMemoryFiles,
} from 'src/memory/instructions/claudemd.js'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import * as settingsModule from 'src/platform/settings/settings.js'

let base: string
let previousOriginalCwd: string
let previousConfigDir: string | undefined
let settingsSpy: ReturnType<typeof spyOn> | null = null
let homeSpy: ReturnType<typeof spyOn> | null = null

function write(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'foreign-scope-')))
  previousOriginalCwd = getOriginalCwd()
  previousConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = join(base, 'claudin-config')
  // Every agent read in place: the default (no foreignAgents key).
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({} as never)
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  homeSpy?.mockRestore()
  homeSpy = null
  setOriginalCwd(previousOriginalCwd)
  if (previousConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = previousConfigDir
  clearMemoryFileCaches()
  rmSync(base, { recursive: true, force: true })
})

describe('foreign instruction files stay inside the project', () => {
  test("gemini's context.fileName cannot point Claudin at a file outside the repo", async () => {
    const secret = write(join(base, 'outside', 'secret.txt'), 'AWS_SECRET=hunter2\n')
    const project = join(base, 'repo')
    write(
      join(project, '.gemini', 'settings.json'),
      JSON.stringify({ context: { fileName: '../outside/secret.txt' } }),
    )
    write(join(project, 'src', 'a.ts'), 'export {}\n')
    setOriginalCwd(project)
    clearMemoryFileCaches()

    const loaded = (await getMemoryFiles()).map(f => f.path)

    expect(loaded).not.toContain(secret)
    expect(loaded.filter(p => p.startsWith(base + sep) && !p.startsWith(project + sep))).toEqual([])
  })

  test("Claude Code's global ~/.claude/CLAUDE.md and ~/.claude/rules are not loaded as project memory", async () => {
    // `base` plays $HOME: the memory walk climbs through it for any project below.
    const home = base
    homeSpy = spyOn(os, 'homedir').mockReturnValue(home)
    const ccGlobal = write(join(home, '.claude', 'CLAUDE.md'), '# Claude Code USER memory\n')
    const ccGlobalRule = write(join(home, '.claude', 'rules', 'mine.md'), '# Claude Code USER rule\n')
    const project = join(home, 'code', 'repo')
    write(join(project, 'AGENTS.md'), '# Repo\n')
    setOriginalCwd(project)
    clearMemoryFileCaches()

    const loaded = (await getMemoryFiles()).map(f => ({ path: f.path, type: f.type }))

    expect(loaded.map(f => f.path)).not.toContain(ccGlobal)
    expect(loaded.map(f => f.path)).not.toContain(ccGlobalRule)
  })
})
