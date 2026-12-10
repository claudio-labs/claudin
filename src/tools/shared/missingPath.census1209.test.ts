// F1 of the 2026-12-02..09 census: a memory file asked for in a memory
// subdirectory it is not in — `.claudin/memory/private/X.md` for a file kept
// at `.claudin/memory/X.md`, or at `~/.claudin/memory/X.md` — got no "Did you
// mean". 10 such misses since 11-01, 9 of them in December. The 12-01 E3 step
// keeps the tail and only swaps the root, and the project listing never sees
// the gitignored memory dir. Each `census 12-09 F1` test is red on main.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { getProjectRoot, setProjectRoot } from 'src/platform/bootstrap/state.js'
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'census1209-missing-')))
  cwd = join(base, 'work', 'proj')
  home = join(base, 'home', '.claudin')
  process.env.CLAUDIN_CONFIG_DIR = home
  setProjectRoot(cwd)
  for (const file of [
    join(cwd, '.claudin/memory/ci-wait-quirks.md'),
    join(home, 'memory/hold-outward.md'),
    join(cwd, '.claudin/memory/team/references/windsurf-ref.md'),
    join(cwd, '.claudin/memory/team/decisions/team-only.md'),
    join(cwd, '.claudin/memory/feedback-project-only.md'),
    join(cwd, '.claudin/memory/MEMORY.md'),
    join(home, 'memory/MEMORY.md'),
    join(cwd, '.claudin/memory/notes-only-in-memory.md'),
    ...['a', 'b', 'c', 'd'].map(d => join(cwd, `.claudin/memory/team/${d}/many.md`)),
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

const hintFor = (path: string, permissions = perms) =>
  runWithCwdOverride(cwd, () => missingPathHint(path, permissions, ignoredListing))

describe('F1 a memory file kept in another memory subdirectory', () => {
  test('census 12-09 F1: memory/private/X suggests memory/X under the same root', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/private/ci-wait-quirks.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/ci-wait-quirks.md')}?`,
    )
  })

  test('census 12-09 F1: <repo> memory/private/X suggests ~/.claudin/memory/X', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/private/hold-outward.md'))).toBe(
      ` Did you mean ${join(home, 'memory/hold-outward.md')}?`,
    )
  })

  test('census 12-09 F1: team/X suggests the team subject dir that holds it', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/team/windsurf-ref.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/team/references/windsurf-ref.md')}?`,
    )
  })

  test('census 12-09 F1: ~/.claudin/memory/X suggests <repo> team/decisions/X', async () => {
    expect(await hintFor(join(home, 'memory/team-only.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/team/decisions/team-only.md')}?`,
    )
  })

  test('F1 control: the exact tail under the sibling root still answers first', async () => {
    expect(await hintFor(join(home, 'memory/feedback-project-only.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/feedback-project-only.md')}?`,
    )
  })

  test('F1 control: a name in no memory dir gets no hint', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/private/nowhere.md'))).toBe('')
  })

  test('F1 control: an index name is no guess — every memory dir has its own MEMORY.md', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/team/references/MEMORY.md'))).toBe('')
  })

  test('F1 control: four files of the same name are no guess', async () => {
    expect(await hintFor(join(cwd, '.claudin/memory/private/many.md'))).toBe('')
  })

  test('F1 control: a path outside the memory dirs is not answered from them', async () => {
    expect(await hintFor(join(cwd, 'docs/notes-only-in-memory.md'))).toBe('')
  })

  test('F1 control: a candidate the deny rules hide is never named', async () => {
    // `//abs/path` is an absolute path in a rule; `/x` is relative to the settings dir.
    const denied = {
      ...perms,
      alwaysDenyRules: { cliArg: [`Read(/${join(cwd, '.claudin/memory/ci-wait-quirks.md')})`] },
    } as typeof perms
    expect(await hintFor(join(cwd, '.claudin/memory/private/ci-wait-quirks.md'), denied)).toBe('')
  })
})
