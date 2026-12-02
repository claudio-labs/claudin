// Found by the 12-01 review round (fix/census-2026-12-01, B4): 577a0d8c keeps a wait going on a
// jq null — "the field may be filled in" — but only for `Cannot iterate over
// null`. jq's errors for a string function on a field that is still null are
// in PERMANENT_FAILURE_RE: `null (null) cannot be matched, as it is not a
// string` (test/match) and `startswith() requires string inputs`. A wait on
// `.conclusion | test("success")` ends `failing` after three polls while the
// run is still going, instead of matching once the field is set.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

const hasJq = spawnSync('jq', ['--version']).status === 0

function makeCtx(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({}),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

beforeAll(() => {
  ;(globalThis as unknown as { MACRO: { VERSION: string } }).MACRO = { VERSION: 'test' }
})

describe('a jq string function on a field that is still null keeps the wait going', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'waitfor-null-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  for (const filter of ['.conclusion | test("success")', '.conclusion | startswith("succ")']) {
    test.skipIf(!hasJq)(`jq '${filter}' matches once the field is filled in`, async () => {
      const file = join(dir, 'run.json')
      writeFileSync(file, '{"conclusion":null}\n')
      const fill = setTimeout(() => writeFileSync(file, '{"conclusion":"success"}\n'), 1_500)
      try {
        const { data } = await WaitForTool.call(
          {
            command: `jq '${filter}' ${file}`,
            until: '^true',
            interval_s: 0.2,
            timeout_s: 5,
            description: 'run concluded',
          } as never,
          makeCtx(),
        )
        expect(data.reason).toBe('match')
      } finally {
        clearTimeout(fill)
      }
    }, 10_000)
  }
})
