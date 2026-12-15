// setupReplMocks stubs whole modules with mock.module, which mock.restore()
// does not revert: a stub left behind replaces the real module for every file
// the run reaches after a REPL suite. The eleven notification hooks' cover
// suites mounted those no-op stubs whenever a REPL suite ran first, and timed
// out waiting for a re-render. So teardownReplMocks puts back every module
// setupReplMocks replaces, and this suite fails when a new stub has no restore.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const SOURCE = readFileSync(join(import.meta.dir, 'replTestHarness.ts'), 'utf8')
const MOCKED_MODULE_RE = /mock\.module\(\s*'([^']+)'/g

function bodyOf(name: string): string {
  const start = SOURCE.indexOf(`export function ${name}(`)
  if (start < 0) throw new Error(`${name} not found in replTestHarness.ts`)
  const next = SOURCE.indexOf('\nexport function ', start + 1)
  return SOURCE.slice(start, next < 0 ? undefined : next)
}

function mockedModules(body: string): string[] {
  return [...body.matchAll(MOCKED_MODULE_RE)].map(match => match[1]!).sort()
}

describe('replTestHarness', () => {
  test('teardownReplMocks puts back every module setupReplMocks stubs', () => {
    const stubbed = mockedModules(bodyOf('setupReplMocks'))
    expect(stubbed.length).toBeGreaterThan(20)
    expect(mockedModules(bodyOf('teardownReplMocks'))).toEqual(stubbed)
  })
})
