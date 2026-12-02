// E3 of the 2026-11-29..12-01 census: a path that names `~/.claudin/<tail>`
// when the file is `<repo>/.claudin/<tail>` (or the other way round), or that
// doubles a segment (`.claudin/.claudin/`), got no "Did you mean" — 6 misses
// since 11-27. The repo's `.gitignore` hides `/.claudin/memory/*`, so the
// project listing never names those files: the hint has to come from the
// sibling root itself. Each `census 12-01 E3` test is red on main.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { getClaudinConfigHomeDir } from 'src/shared/envUtils.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { missingPathHint } from 'src/tools/shared/missingPath.js'
import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'

let base = ''
let cwd = ''
let home = ''
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
const priorProjectRoot = getProjectRoot()
const perms = getEmptyToolPermissionContext()
// What the gitignore-respecting listing returns for `.claudin/memory/*`.
const ignoredListing = async () => [] as string[]

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'census1201-missing-')))
  // Not siblings: the config home must not sit under the cwd's parent, or the
  // older "same path under the cwd" guess would be the one answering.
  cwd = join(base, 'work', 'proj')
  home = join(base, 'home', '.claudin')
  process.env.CLAUDIN_CONFIG_DIR = home
  setProjectRoot(cwd)
  for (const file of [
    join(cwd, '.claudin/memory/feedback-project-only.md'),
    join(home, 'memory/feedback-home-only.md'),
    join(cwd, 'scripts/bench/ab/session-cache-ab.ts'),
  ]) {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, 'x\n')
  }
})

afterAll(() => {
  setProjectRoot(priorProjectRoot)
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  rmSync(base, { recursive: true, force: true })
})

const hintFor = (path: string, listing = ignoredListing) =>
  runWithCwdOverride(cwd, () => missingPathHint(path, perms, listing))

describe('E3 the same tail under the sibling config root', () => {
  test('census 12-01 E3: a missing ~/.claudin/<tail> suggests <cwd>/.claudin/<tail>', async () => {
    expect(getClaudinConfigHomeDir()).toBe(home)
    expect(await hintFor(join(home, 'memory/feedback-project-only.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/feedback-project-only.md')}?`,
    )
  })

  test('census 12-01 E3: a missing <cwd>/.claudin/<tail> suggests ~/.claudin/<tail>', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/feedback-home-only.md'))).toBe(
      ` Did you mean ${join(home, 'memory/feedback-home-only.md')}?`,
    )
  })

  test('census 12-01 E3: a doubled `.claudin/.claudin/` segment collapses to the file', async () => {
    expect(await hintFor(join(cwd, '.claudin/.claudin/memory/feedback-project-only.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/feedback-project-only.md')}?`,
    )
  })

  test('E3 control: a tail that exists under neither root gets no hint', async () => {
    expect(await hintFor(join(home, 'memory/feedback-nowhere.md'))).toBe('')
    expect(await hintFor(join(cwd, '.claudin/memory/feedback-nowhere.md'))).toBe('')
  })

  test('E3 control: a moved file under the cwd is still found by the listing', async () => {
    const listing = async () => [join(cwd, 'scripts/bench/ab/session-cache-ab.ts')]
    expect(await hintFor(join(cwd, 'scripts/bench/tokens/session-cache-ab.ts'), listing)).toBe(
      ` Did you mean ${join(cwd, 'scripts/bench/ab/session-cache-ab.ts')}?`,
    )
  })
})
