// F1 of the 2026-12-02..09 census: a memory file asked for in a memory
// subdirectory it is not in — `.claudin/memory/private/X.md` for a file kept
// at `.claudin/memory/X.md`, or at `~/.claudin/memory/X.md` — got no "Did you
// mean". 10 such misses since 11-01, 9 of them in December. The 12-01 E3 step
// keeps the tail and only swaps the root, and the project listing never sees
// the gitignored memory dir. Each `census 12-09 F1` test is red on main.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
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

// The 12-09 review round: the memory walk followed symlinks with no bound,
// a project rooted at the home dir searched the same memory dir twice, and
// the memory step pre-empted the more specific same-directory guesses.
describe('review 12-09: the memory walk, its roots and its place in the chain', () => {
  const touch = (file: string): void => {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, 'x\n')
  }
  const inRoot = async (project: string, config: string, path: string): Promise<string> => {
    process.env.CLAUDIN_CONFIG_DIR = config
    setProjectRoot(project)
    try {
      return await runWithCwdOverride(project, () => missingPathHint(path, perms, ignoredListing))
    } finally {
      process.env.CLAUDIN_CONFIG_DIR = home
      setProjectRoot(cwd)
    }
  }

  test('review 12-09: a project rooted at the home dir names its one file once', async () => {
    // claudin run from ~: <projectRoot>/.claudin IS the config home.
    const root = join(base, 'homeroot')
    const config = join(root, '.claudin')
    touch(join(config, 'memory/only-once.md'))
    expect(await inRoot(root, config, join(config, 'memory/private/only-once.md'))).toBe(
      ` Did you mean ${join(config, 'memory/only-once.md')}?`,
    )
  })

  test('review 12-09: a project rooted at the home dir still guesses between two files', async () => {
    const root = join(base, 'homeroot2')
    const config = join(root, '.claudin')
    touch(join(config, 'memory/team/a/twice.md'))
    touch(join(config, 'memory/team/b/twice.md'))
    expect(await inRoot(root, config, join(config, 'memory/private/twice.md'))).toBe(
      ` Did you mean ${join(config, 'memory/team/a/twice.md')} or ${join(config, 'memory/team/b/twice.md')}?`,
    )
  })

  test('review 12-09: a symlink loop in a memory dir does not silence the memory step', async () => {
    const project = join(base, 'loopproj')
    const config = join(base, 'loophome', '.claudin')
    touch(join(project, '.claudin/memory/kept-here.md'))
    mkdirSync(join(project, '.claudin/memory/team'), { recursive: true })
    symlinkSync('..', join(project, '.claudin/memory/team/up'))
    expect(await inRoot(project, config, join(project, '.claudin/memory/private/kept-here.md'))).toBe(
      ` Did you mean ${join(project, '.claudin/memory/kept-here.md')}?`,
    )
  })

  test('review 12-09: two symlink loops end the walk instead of running it forever', async () => {
    // The old `readdir({ recursive: true })` never returned here and kept
    // walking for the life of the process, so this pin is not on the red commit.
    const project = join(base, 'hangproj')
    const config = join(base, 'hanghome', '.claudin')
    touch(join(project, '.claudin/memory/k.md'))
    for (const dir of ['a', 'b']) {
      mkdirSync(join(project, `.claudin/memory/${dir}`), { recursive: true })
      symlinkSync('..', join(project, `.claudin/memory/${dir}/up`))
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      inRoot(project, config, join(project, '.claudin/memory/private/k.md')),
      new Promise<string>(resolve => {
        timer = setTimeout(() => resolve('still walking after 5 s'), 5_000)
      }),
    ]).finally(() => clearTimeout(timer))
    expect(outcome).toBe(` Did you mean ${join(project, '.claudin/memory/k.md')}?`)
  }, 10_000)

  test('review 12-09: the same name with another extension in the same directory answers first', async () => {
    touch(join(cwd, '.claudin/memory/order-note.txt'))
    touch(join(cwd, '.claudin/memory/team/x/order-note.md'))
    expect(await hintFor(join(cwd, '.claudin/memory/order-note.md'))).toBe(' Did you mean order-note.txt?')
  })

  test('review 12-09: a doubled segment answers before the memory step', async () => {
    touch(join(cwd, '.claudin/memory/doubled.md'))
    touch(join(cwd, '.claudin/memory/team/y/doubled.md'))
    expect(await hintFor(join(cwd, '.claudin/memory/memory/doubled.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/doubled.md')}?`,
    )
  })

  test('review 12-09: the exact tail under the sibling root answers before the memory step', async () => {
    touch(join(cwd, '.claudin/memory/tail-first.md'))
    touch(join(cwd, '.claudin/memory/team/z/tail-first.md'))
    expect(await hintFor(join(home, 'memory/tail-first.md'))).toBe(` Did you mean ${join(cwd, '.claudin/memory/tail-first.md')}?`)
  })

  test('review 12-09: three files of the name are still a guess, in path order', async () => {
    for (const dir of ['p', 'q', 'r']) touch(join(cwd, `.claudin/memory/team/${dir}/thrice.md`))
    expect(await hintFor(join(cwd, '.claudin/memory/private/thrice.md'))).toBe(
      ` Did you mean ${['p', 'q'].map(d => join(cwd, `.claudin/memory/team/${d}/thrice.md`)).join(', ')} or ${join(cwd, '.claudin/memory/team/r/thrice.md')}?`,
    )
  })

  test('review 12-09: a project with no memory dir of its own is answered from the home one', async () => {
    const project = join(base, 'nomemory')
    const config = join(base, 'nomemoryhome', '.claudin')
    mkdirSync(project, { recursive: true })
    touch(join(config, 'memory/home-only-note.md'))
    expect(await inRoot(project, config, join(project, '.claudin/memory/private/home-only-note.md'))).toBe(
      ` Did you mean ${join(config, 'memory/home-only-note.md')}?`,
    )
  })

  // The walk's limits, each at its boundary.
  test('review2 12-09: the walk reads four levels down and not five', async () => {
    const project = join(base, 'depth')
    const config = join(base, 'depthhome', '.claudin')
    touch(join(project, '.claudin/memory/a/b/c/four-deep.md'))
    touch(join(project, '.claudin/memory/a/b/c/d/five-deep.md'))
    mkdirSync(config, { recursive: true })
    expect(await inRoot(project, config, join(project, '.claudin/memory/private/four-deep.md'))).toBe(
      ` Did you mean ${join(project, '.claudin/memory/a/b/c/four-deep.md')}?`,
    )
    expect(await inRoot(project, config, join(project, '.claudin/memory/private/five-deep.md'))).toBe('')
  })

  test('review2 12-09: a symlinked subdirectory is walked', async () => {
    const project = join(base, 'linkedsub')
    const config = join(base, 'linkedsubhome', '.claudin')
    const outside = join(base, 'shared-notes')
    touch(join(outside, 'linked-note.md'))
    mkdirSync(join(project, '.claudin/memory'), { recursive: true })
    mkdirSync(config, { recursive: true })
    symlinkSync(outside, join(project, '.claudin/memory/shared'))
    expect(await inRoot(project, config, join(project, '.claudin/memory/private/linked-note.md'))).toBe(
      ` Did you mean ${join(project, '.claudin/memory/shared/linked-note.md')}?`,
    )
  })

  test('review2 12-09: the walk stops at 5,000 entries', async () => {
    const project = join(base, 'crowded')
    const config = join(base, 'crowdedhome', '.claudin')
    const memory = join(project, '.claudin/memory')
    mkdirSync(memory, { recursive: true })
    mkdirSync(config, { recursive: true })
    // 5,000 entries at the top level fill the cap before level 1 is read.
    for (let i = 0; i < 5_000; i++) writeFileSync(join(memory, `n${i}.md`), '')
    touch(join(memory, 'deep/past-the-cap.md'))
    expect(await inRoot(project, config, join(memory, 'private/past-the-cap.md'))).toBe('')
  })
})

// The second 12-09 review round: in a worktree the project memory lives under
// the canonical git root (paths.ts, getPrivateMemPath), not under the
// worktree, and the memory step still answered before step 3's same-directory
// guess.
describe('review2 12-09: the canonical root, and step 3 before the memory step', () => {
  const touch = (file: string): void => {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, 'x\n')
  }

  test('review2 12-09: in a worktree session, a miss under the shared memory dir is hinted', async () => {
    const main = join(base, 'wtmain')
    const worktree = join(base, 'wt')
    mkdirSync(main, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'ignore' })
    git('init', '-q')
    writeFileSync(join(main, 'README'), 'x\n')
    git('add', 'README')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
    git('worktree', 'add', '-q', worktree)
    touch(join(main, '.claudin/memory/wt-note.md'))
    setProjectRoot(worktree)
    try {
      const hint = await runWithCwdOverride(worktree, () =>
        missingPathHint(join(main, '.claudin/memory/private/wt-note.md'), perms, ignoredListing),
      )
      expect(hint).toBe(` Did you mean ${join(main, '.claudin/memory/wt-note.md')}?`)
    } finally {
      setProjectRoot(cwd)
    }
  })

  test('review2 12-09: a sibling that starts with the name answers before the memory step', async () => {
    touch(join(cwd, '.claudin/memory/team/order3-notes.md'))
    touch(join(cwd, '.claudin/memory/team/q/order3.md'))
    expect(await hintFor(join(cwd, '.claudin/memory/team/order3.md'))).toBe(
      ` Did you mean ${join(cwd, '.claudin/memory/team/order3-notes.md')}?`,
    )
  })
})
