/**
 * What `/init`'s discovery block must survive, and what it must watch.
 *
 * 1. A dangling rule link, which every loader tolerates, must not make the
 *    report — and with it /init — throw.
 * 2. A Cursor "Agent Requested"/"Manual" rule is a skill, so the skill
 *    watcher follows `.cursor/rules` like the other translated sources.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import {
  clearForeignConfigCaches,
  foreignSkillSourceDirsAt,
} from 'src/platform/foreignConfig/inPlace.js'
import { describeForeignProjectConfig } from 'src/platform/foreignConfig/report.js'
import * as settingsModule from 'src/platform/settings/settings.js'

const roots: string[] = []
let project: string
let settingsSpy: ReturnType<typeof spyOn> | null = null
let previousConfigDir: string | undefined

function write(relative: string, content: string): void {
  const path = join(project, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'review-report-')))
  roots.push(project)
  previousConfigDir = process.env.CLAUDIN_CONFIG_DIR
  process.env.CLAUDIN_CONFIG_DIR = join(project, '..', `${project.split('/').pop()}-cfg`)
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({} as never)
})

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
  if (previousConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = previousConfigDir
  clearForeignConfigCaches()
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('the /init report and the skill watcher', () => {
  test('/init report survives a dangling rule symlink', async () => {
    write('.claude/rules/ok.md', '# ok\n')
    mkdirSync(join(project, '.claude', 'rules'), { recursive: true })
    symlinkSync('../../shared/gone.md', join(project, '.claude', 'rules', 'gone.md'))

    let thrown: unknown = null
    let report: string | null = null
    try {
      report = await describeForeignProjectConfig(project)
    } catch (e) {
      thrown = e
    }

    expect(String(thrown)).toBe('null')
    expect(report).toContain('.claude/rules/')
  })

  test('the skill watcher follows .cursor/rules (agent-requested/manual rules are skills)', () => {
    write('.cursor/rules/c.mdc', '---\ndescription: when reviewing\n---\nreview carefully\n')

    expect(foreignSkillSourceDirsAt(project, ['cursor'])).toContain(
      join(project, '.cursor', 'rules'),
    )
  })
})
