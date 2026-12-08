/**
 * `/import` skips only the instruction file the root chain actually loads.
 * The chain loads ONE file per directory: GEMINI.md loads only when AGENTS.md,
 * CLAUDE.md and .claude/CLAUDE.md are all absent. With `.claude/CLAUDE.md`
 * present, GEMINI.md is not loaded in place, so /import still offers it and
 * does not claim it is read.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { getProjectInstructionFilePath } from 'src/memory/instructions/projectInstructions.js'
import { foreignInstructionFiles } from 'src/platform/foreignConfig/inPlace.js'
import { collectImportPlan } from 'src/platform/import/collect.js'
import { createCollectContext } from 'src/platform/import/context.js'
import * as settingsModule from 'src/platform/settings/settings.js'

let root: string
let project: string
let settingsSpy: ReturnType<typeof spyOn> | null = null

function write(relative: string, content: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'review-import-')))
  project = join(root, 'repo')
  mkdirSync(join(root, 'home'), { recursive: true })
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({} as never)
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  rmSync(root, { recursive: true, force: true })
})

test('GEMINI.md that the chain does not load is still offered by /import', async () => {
  write('.claude/CLAUDE.md', '# Claude Code project memory\n')
  write('GEMINI.md', '# Gemini-only instructions\n')

  // In place, the chain loads .claude/CLAUDE.md, not GEMINI.md.
  expect(
    getProjectInstructionFilePath(project, existsSync, dir => foreignInstructionFiles(dir)),
  ).toBe(join(project, '.claude', 'CLAUDE.md'))

  const ctx = createCollectContext({
    cwd: project,
    homeDir: join(root, 'home'),
    claudinHomeDir: join(root, 'home', '.claudin'),
    env: {},
  })
  const plan = await collectImportPlan(ctx, ['gemini'], ['claude', 'gemini'])

  const offered = plan.artifacts.filter(a => a.kind === 'instructions' && a.scope === 'project')
  const claimed = plan.notImportable.filter(n => n.detail.includes('instruction file'))
  expect({ offered: offered.length, claimed: claimed.map(n => n.detail) }).toEqual({
    offered: 1,
    claimed: [],
  })
})
