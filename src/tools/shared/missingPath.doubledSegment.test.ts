// Found by the 12-01 review round (fix/census-2026-12-01, E3): the doubled-segment collapse runs
// before `findSimilarFile` and accepts anything `stat` finds, a directory
// included. A file read without its extension inside a directory of the same
// name — `src/cli/cli` for `src/cli/cli.ts` — used to get "Did you mean
// cli.ts?"; it now gets the DIRECTORY `src/cli`, which Read refuses.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { missingPathHint } from 'src/tools/shared/missingPath.js'
import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'

let base = ''
let cwd = ''
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
const perms = getEmptyToolPermissionContext()

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'review-missing-')))
  cwd = join(base, 'proj')
  process.env.CLAUDIN_CONFIG_DIR = join(base, 'home', '.claudin')
  mkdirSync(join(cwd, 'src', 'cli'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'cli', 'cli.ts'), 'export {}\n')
})

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  rmSync(base, { recursive: true, force: true })
})

describe('the doubled-segment guess does not beat the same name with its extension', () => {
  test('`src/cli/cli` suggests cli.ts, not the directory src/cli', async () => {
    const hint = await runWithCwdOverride(cwd, () =>
      missingPathHint(join(cwd, 'src', 'cli', 'cli'), perms, async () => [join(cwd, 'src', 'cli', 'cli.ts')]),
    )
    expect(hint).not.toBe(` Did you mean ${join(cwd, 'src', 'cli')}?`)
    expect(hint).toContain('cli.ts')
  })
})
