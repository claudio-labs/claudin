// A test file that clears CLAUDIN_CONFIG_DIR must put back the value it found.
//
// Every run has it set to a temp dir, by the preload or by the worker of `bun
// run test:parallel`, and a suite that deleted it sent every later file in
// that process to the developer's real ~/.claudin: a REPL suite read the
// user's effort setting and timed out waiting for "◐ medium" (2026-12-16). A whole-env snapshot
// (`{ ...process.env }`) counts as putting it back, and so does the usual
// `else process.env.CLAUDIN_CONFIG_DIR = saved` after a list of saved keys.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join, relative } from 'path'

import {
  CREDENTIALS_SERVICE_SUFFIX,
  getKeychainLoginsItem,
  getSecureStorageServiceName,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import { getClaudinConfigHomeDir } from 'src/shared/envUtils.js'

const REPO_ROOT = join(import.meta.dir, '..', '..')
const TEST_FILE_RE = /(\.|_)(test|spec)\.(ts|tsx)$/
const CLEARS_RE = /delete process\.env\.CLAUDIN_CONFIG_DIR\b/
const RESTORES_RE =
  /[=:]\s*process\.env\.CLAUDIN_CONFIG_DIR\b|\{\s*\.\.\.process\.env\s*\}|=\s*process\.env\s*;?\s*$|else\s+process\.env\.CLAUDIN_CONFIG_DIR\s*=/m

function trackedTestFiles(): string[] {
  const run = Bun.spawnSync(['git', 'ls-files', '-z', 'src', 'scripts'], { cwd: REPO_ROOT })
  return run.stdout
    .toString()
    .split('\0')
    .filter(file => TEST_FILE_RE.test(file))
    .map(file => join(REPO_ROOT, file))
}

describe('CLAUDIN_CONFIG_DIR is put back', () => {
  const clearing = trackedTestFiles().filter(file => CLEARS_RE.test(readFileSync(file, 'utf8')))

  test('the scan sees the suites that clear it, the correct ones included', () => {
    expect(clearing.map(file => relative(REPO_ROOT, file))).toContain('src/skills/ui/SkillsMenu.test.tsx')
  })

  test('every suite that clears it puts back the value it found', () => {
    const offenders = clearing.filter(file => !RESTORES_RE.test(readFileSync(file, 'utf8')))
    expect(offenders.map(file => relative(REPO_ROOT, file))).toEqual([])
  })
})

test("a test run is off the developer's config dir and the Keychain items of their logins", () => {
  expect(getClaudinConfigHomeDir()).not.toBe(join(homedir(), '.claudin'))
  expect(getKeychainLoginsItem()).not.toBe('Claudin-credentials')
  expect(getSecureStorageServiceName(CREDENTIALS_SERVICE_SUFFIX)).not.toBe('Claude Code-credentials')
})
