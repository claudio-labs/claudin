/**
 * The `harness` setting read from real settings files, across the layers.
 *
 * It replaced `foreignAgents`, an array the settings merge UNIONED across
 * layers, so a `settings.local.json` could never narrow what the project or
 * the user file already listed. A scalar follows the normal precedence: the
 * most specific file that sets it wins.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { getEnabledForeignAgents, getHarness } from 'src/platform/foreignConfig/inPlace.js'
import { getSettingsForSource } from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'

let root: string
const savedCwd = getOriginalCwd()
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

const userFile = (): string => join(root, 'cfg', 'settings.json')
const projectFile = (): string => join(root, 'proj', '.claudin', 'settings.json')
const localFile = (): string => join(root, 'proj', '.claudin', 'settings.local.json')

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'harness-setting-')))
  mkdirSync(join(root, 'proj'), { recursive: true })
  mkdirSync(join(root, 'cfg'), { recursive: true })
  setOriginalCwd(join(root, 'proj'))
  process.env.CLAUDIN_CONFIG_DIR = join(root, 'cfg')
  resetSettingsCache()
})

afterEach(() => {
  resetSettingsCache()
  setOriginalCwd(savedCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

describe('the harness setting across settings files', () => {
  test('no file sets it: every agent', () => {
    expect(getEnabledForeignAgents()).toHaveLength(8)
  })

  test('the local file alone picks its agent', () => {
    write(localFile(), { harness: 'claude' })
    expect(getEnabledForeignAgents()).toEqual(['claude'])
  })

  test('the local file wins over the project file', () => {
    write(projectFile(), { harness: 'gemini' })
    write(localFile(), { harness: 'claude' })
    expect(getEnabledForeignAgents()).toEqual(['claude'])
  })

  test('"none" in the local file wins over an agent in the user file', () => {
    write(userFile(), { harness: 'opencode' })
    write(localFile(), { harness: 'none' })
    expect(getEnabledForeignAgents()).toEqual([])
  })

  test('the project file wins over the user file', () => {
    write(userFile(), { harness: 'opencode' })
    write(projectFile(), { harness: 'all' })
    expect(getEnabledForeignAgents()).toHaveLength(8)
  })

  test('a value that is not a harness counts as unset, and the rest of its file still loads', () => {
    // A label where the value belongs, as a hand edit or a model could write it.
    write(localFile(), { harness: 'Claude Code', permissions: { allow: ['Bash(ls)'] } })
    expect(getSettingsForSource('localSettings')?.permissions?.allow).toEqual(['Bash(ls)'])
    expect(getHarness()).toBeUndefined()
    expect(getEnabledForeignAgents()).toHaveLength(8)
  })
})
