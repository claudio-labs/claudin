/**
 * A `CLAUDE.md` that links to a file of another name (`docs/AI.md`) is still
 * the loaded project instruction file for /memory. Recorded under the link's
 * target, it was not, and the "Project instructions" row pointed at a NEW
 * `AGENTS.md` — which, once created, outranks CLAUDE.md and hides it.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  clearMemoryFileCaches,
  getMemoryFiles,
} from 'src/memory/instructions/claudemd.js'
import { getProjectMemoryPathForSelector } from 'src/memory/ui/memoryFileSelectorPaths.js'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import * as settingsModule from 'src/platform/settings/settings.js'

let project: string
let previousOriginalCwd: string
let previousConfigDir: string | undefined
let settingsSpy: ReturnType<typeof spyOn> | null = null

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'review-selector-')))
  previousOriginalCwd = getOriginalCwd()
  previousConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = join(project, '.cfg')
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({} as never)
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  setOriginalCwd(previousOriginalCwd)
  if (previousConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = previousConfigDir
  clearMemoryFileCaches()
  rmSync(project, { recursive: true, force: true })
})

test('/memory edits the linked CLAUDE.md, not a new AGENTS.md that would shadow it', async () => {
  mkdirSync(join(project, 'docs'))
  writeFileSync(join(project, 'docs', 'AI.md'), '# Project rules for agents\n')
  symlinkSync('docs/AI.md', join(project, 'CLAUDE.md'))
  setOriginalCwd(project)
  clearMemoryFileCaches()

  const files = await getMemoryFiles()

  expect(getProjectMemoryPathForSelector(files, project)).toBe(join(project, 'CLAUDE.md'))
})

test('/memory edits the .claude/CLAUDE.md the chain loaded, not a new AGENTS.md', async () => {
  mkdirSync(join(project, '.claude'))
  writeFileSync(join(project, '.claude', 'CLAUDE.md'), '# Claude Code project memory\n')
  setOriginalCwd(project)
  clearMemoryFileCaches()

  const files = await getMemoryFiles()

  expect(getProjectMemoryPathForSelector(files, project)).toBe(
    join(project, '.claude', 'CLAUDE.md'),
  )
})
