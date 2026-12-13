import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { MAX_MOVED_FILES, resolveMove, resolveMoves } from 'src/tools/RefactorTool/move/files.js'

let dir: string

function write(rel: string, body = 'x\n'): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-files-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('resolveMove', () => {
  test('a file to a new path', () => {
    const from = write('src/a/foo.ts')
    expect(resolveMove('src/a/foo.ts', 'src/b/bar.ts', dir)).toEqual({
      files: [{ from, to: join(dir, 'src/b/bar.ts') }],
      units: [],
      dirs: new Map(),
      repair: false,
      warnings: [],
    })
  })

  test('a file into a directory, by a trailing slash or because it exists', () => {
    const from = write('src/a/foo.ts')
    write('src/c/keep.ts')
    expect(resolveMove('src/a/foo.ts', 'src/b/', dir)).toMatchObject({ files: [{ from, to: join(dir, 'src/b/foo.ts') }] })
    expect(resolveMove('src/a/foo.ts', 'src/c', dir)).toMatchObject({ files: [{ from, to: join(dir, 'src/c/foo.ts') }] })
  })

  test('a directory lists every file under it, its .git as a unit, and records the directory move', () => {
    write('src/a/one.ts')
    write('src/a/deep/two.ts')
    write('src/a/.git/HEAD')
    const result = resolveMove('src/a', 'src/b', dir)
    if ('error' in result) throw new Error(result.error)
    expect(result.files.map(f => [f.from.slice(dir.length), f.to.slice(dir.length)]).sort()).toEqual([
      ['/src/a/deep/two.ts', '/src/b/deep/two.ts'],
      ['/src/a/one.ts', '/src/b/one.ts'],
    ])
    expect(result.units).toEqual([{ from: join(dir, 'src/a/.git'), to: join(dir, 'src/b/.git') }])
    expect(result.dirs).toEqual(new Map([[join(dir, 'src/a'), join(dir, 'src/b')]]))
  })

  test('a file that already moved is a repair, resolved back to where it was', () => {
    const landed = write('src/b/foo.ts')
    expect(resolveMove('src/a/foo.ts', 'src/b/foo.ts', dir)).toEqual({
      files: [{ from: join(dir, 'src/a/foo.ts'), to: landed }],
      units: [],
      dirs: new Map(),
      repair: true,
      warnings: [],
    })
    expect(resolveMove('src/a/foo.ts', 'src/b/', dir)).toMatchObject({ repair: true, files: [{ to: landed }] })
  })

  test('a directory that already moved is a repair of each of its files', () => {
    write('src/b/one.ts')
    const result = resolveMove('src/a', 'src/b', dir)
    if ('error' in result) throw new Error(result.error)
    expect(result.repair).toBe(true)
    expect(result.files).toEqual([{ from: join(dir, 'src/a/one.ts'), to: join(dir, 'src/b/one.ts') }])
    expect(result.dirs).toEqual(new Map([[join(dir, 'src/a'), join(dir, 'src/b')]]))
  })

  test('refusals', () => {
    write('src/a/foo.ts')
    write('src/b/foo.ts')
    mkdirSync(join(dir, 'empty'))
    const cases: Array<[string, string, string]> = [
      ['src/a/foo.ts', 'src/b/foo.ts', 'src/b/foo.ts already exists'],
      ['src/a', 'src/a/', '`from` and `to` are the same path'],
      ['empty', 'full', 'is an empty directory'],
      ['src/nothing.ts', 'src/also-nothing.ts', 'there is nothing to move, nor a move to repair'],
    ]
    for (const [from, to, message] of cases) {
      const result = resolveMove(from, to, dir)
      expect('error' in result && result.error).toContain(message)
    }
  })

  // The directed Rust case asked for every SQL file in migrations/ to go into
  // migrations/sqlite/, and Sonnet 5.5 sent exactly that call: it was refused
  // as a move into itself, and the model went through a temporary directory.
  test('a directory moves its files down into a new subdirectory of its own', () => {
    write('migrations/001_init.sql')
    write('migrations/002_users.sql')
    const result = resolveMove('migrations', 'migrations/sqlite', dir)
    if ('error' in result) throw new Error(result.error)
    expect(result.files).toEqual([
      { from: join(dir, 'migrations/001_init.sql'), to: join(dir, 'migrations/sqlite/001_init.sql') },
      { from: join(dir, 'migrations/002_users.sql'), to: join(dir, 'migrations/sqlite/002_users.sql') },
    ])
    // A reference to the directory itself (`sqlx::migrate!("../migrations")`) follows it.
    expect(result.dirs).toEqual(new Map([[join(dir, 'migrations'), join(dir, 'migrations/sqlite')]]))
  })

  test('into a subdirectory that already holds files: those stay, and the directory reference does not move', () => {
    write('migrations/001_init.sql')
    write('migrations/sqlite/000_base.sql')
    const result = resolveMove('migrations', 'migrations/sqlite/', dir)
    if ('error' in result) throw new Error(result.error)
    expect(result.files).toEqual([{ from: join(dir, 'migrations/001_init.sql'), to: join(dir, 'migrations/sqlite/001_init.sql') }])
    expect(result.dirs).toEqual(new Map())
    write('migrations/sqlite/001_init.sql')
    expect((resolveMove('migrations', 'migrations/sqlite', dir) as { error: string }).error).toContain(
      'migrations/sqlite/001_init.sql already exists',
    )
  })

  test('a name that differs only in case from a sibling is a warning', () => {
    write('src/a/Grove.tsx')
    write('src/b/grove.ts')
    const result = resolveMove('src/a/Grove.tsx', 'src/b/', dir)
    if ('error' in result) throw new Error(result.error)
    expect(result.warnings).toEqual([
      'src/b/Grove.tsx lands beside src/b/grove.ts: names that differ only in case collide on a case-insensitive disk (macOS, Windows).',
    ])
  })

  test('one Go file into another directory is refused; the whole package moves', () => {
    write('pkg/a/one.go', 'package a\n')
    write('pkg/a/two.go', 'package a\n')
    const single = resolveMove('pkg/a/one.go', 'pkg/b/one.go', dir)
    expect('error' in single && single.error).toContain('puts it in another Go package')
    const whole = resolveMove('pkg/a', 'pkg/b', dir)
    expect('error' in whole).toBe(false)
  })

  test('a directory past the file limit is refused', () => {
    mkdirSync(join(dir, 'big'))
    for (let i = 0; i <= MAX_MOVED_FILES; i++) writeFileSync(join(dir, 'big', `f${i}.txt`), '')
    const result = resolveMove('big', 'huge', dir)
    expect('error' in result && result.error).toContain(`holds ${MAX_MOVED_FILES + 1} files, over the ${MAX_MOVED_FILES}-file limit`)
  })
})

// The directed #425 runs on the batch build (2026-12-13) moved migrations/*.sql
// as a list of 80 entries, ~5k output tokens each time; one tried the glob and
// was refused. And since the directory itself did not move, its own reference
// (`sqlx::migrate!("../../migrations")`) stayed, and each run sed-ed it by hand.
describe('resolveMoves: globs and emptied directories', () => {
  /** resolveMoves reads relative paths as the file tools do: from the session's directory. */
  const inDir = <T>(fn: () => T): T => runWithCwdOverride(dir, fn)

  test('a glob in `from` moves each match into `to`', () => {
    write('migrations/001_init.sql')
    write('migrations/002_users.sql')
    write('migrations/README.md')
    const result = inDir(() => resolveMoves([{ from: 'migrations/*.sql', to: 'migrations/sqlite' }], dir))
    if ('error' in result) throw new Error(result.error)
    expect(result.files).toEqual([
      { from: join(dir, 'migrations/001_init.sql'), to: join(dir, 'migrations/sqlite/001_init.sql') },
      { from: join(dir, 'migrations/002_users.sql'), to: join(dir, 'migrations/sqlite/002_users.sql') },
    ])
    // README.md stays, so the directory is not emptied and its references stay.
    expect(result.dirs).toEqual(new Map())
  })

  test('a glob that matches nothing, or globs above its last part, is refused', () => {
    write('migrations/001_init.sql')
    const none = inDir(() => resolveMoves([{ from: 'migrations/*.rs', to: 'migrations/sqlite' }], dir))
    expect('error' in none && none.error).toContain('matches nothing')
    const deep = inDir(() => resolveMoves([{ from: '*/001_init.sql', to: 'x' }], dir))
    expect('error' in deep && deep.error).toContain('last part')
  })

  test('a batch that empties a directory into one new one moves the directory reference too', () => {
    write('migrations/001_init.sql')
    write('migrations/002_users.sql')
    const listed = inDir(() =>
      resolveMoves(
        [
          { from: 'migrations/001_init.sql', to: 'migrations/sqlite/001_init.sql' },
          { from: 'migrations/002_users.sql', to: 'migrations/sqlite/002_users.sql' },
        ],
        dir,
      ),
    )
    if ('error' in listed) throw new Error(listed.error)
    expect(listed.dirs).toEqual(new Map([[join(dir, 'migrations'), join(dir, 'migrations/sqlite')]]))
    const globbed = inDir(() => resolveMoves([{ from: 'migrations/*', to: 'migrations/sqlite/' }], dir))
    if ('error' in globbed) throw new Error(globbed.error)
    expect(globbed.dirs).toEqual(new Map([[join(dir, 'migrations'), join(dir, 'migrations/sqlite')]]))
  })

  test('into a directory that already exists, the directory reference stays', () => {
    write('migrations/001_init.sql')
    write('migrations/002_users.sql')
    write('db/keep.sql')
    const result = inDir(() => resolveMoves([{ from: 'migrations/*.sql', to: 'db' }], dir))
    if ('error' in result) throw new Error(result.error)
    expect(result.files.map(file => file.to)).toEqual([join(dir, 'db/001_init.sql'), join(dir, 'db/002_users.sql')])
    expect(result.dirs).toEqual(new Map())
  })
})

// The 2026-12-13 review round: a path is what it names before it is a glob
// (Next.js and SvelteKit name route directories `[id]`), and a directory that
// is another name of its destination, or holds a checkout of its own, is not
// moved file by file.
describe('resolveMoves: literal brackets, absolute globs, aliases, submodules', () => {
  const inDir = <T>(fn: () => T): T => runWithCwdOverride(dir, fn)

  test('a file under a bracketed route directory moves as named', () => {
    write('app/[id]/page.tsx')
    const result = inDir(() => resolveMoves([{ from: 'app/[id]/page.tsx', to: 'app/[id]/view.tsx' }], dir))
    if ('error' in result) throw new Error(result.error)
    expect(result.files).toEqual([{ from: join(dir, 'app/[id]/page.tsx'), to: join(dir, 'app/[id]/view.tsx') }])
  })

  test('a bracketed directory moves, and once moved the same call is a repair', () => {
    write('app/[slug]/page.tsx')
    const moved = inDir(() => resolveMoves([{ from: 'app/[slug]', to: 'app/posts' }], dir))
    if ('error' in moved) throw new Error(moved.error)
    expect(moved.dirs).toEqual(new Map([[join(dir, 'app/[slug]'), join(dir, 'app/posts')]]))
    renameSync(join(dir, 'app/[slug]'), join(dir, 'app/posts'))
    const repaired = inDir(() => resolveMoves([{ from: 'app/[slug]', to: 'app/posts' }], dir))
    if ('error' in repaired) throw new Error(repaired.error)
    expect(repaired.repair).toBe(true)
    expect(repaired.files).toEqual([{ from: join(dir, 'app/[slug]/page.tsx'), to: join(dir, 'app/posts/page.tsx') }])
  })

  test('a glob under a bracketed directory expands', () => {
    write('app/[id]/page.tsx')
    write('app/[id]/layout.tsx')
    const result = inDir(() => resolveMoves([{ from: 'app/[id]/*.tsx', to: 'app/view/' }], dir))
    if ('error' in result) throw new Error(result.error)
    expect(result.files.map(file => file.to)).toEqual([join(dir, 'app/view/layout.tsx'), join(dir, 'app/view/page.tsx')])
  })

  test('a glob into a subdirectory of its own parent, both absolute and `to` ending in a slash', () => {
    write('src/a.ts')
    write('src/b.ts')
    write('src/core/keep.ts')
    const result = inDir(() => resolveMoves([{ from: join(dir, 'src/*'), to: `${join(dir, 'src/core')}/` }], dir))
    if ('error' in result) throw new Error(result.error)
    expect(result.files).toEqual([
      { from: join(dir, 'src/a.ts'), to: join(dir, 'src/core/a.ts') },
      { from: join(dir, 'src/b.ts'), to: join(dir, 'src/core/b.ts') },
    ])
  })

  // On a case-insensitive disk (macOS, Windows) `src/foo` IS `src/Foo`: read as
  // an existing directory to move into, the move went into itself. A link
  // stands in for that disk here.
  test('a directory and another name of it are refused, with the two-step way', () => {
    write('src/Foo/a.ts')
    symlinkSync(join(dir, 'src/Foo'), join(dir, 'src/foo'))
    const result = resolveMove('src/Foo', 'src/foo', dir)
    expect('error' in result ? result.error : 'moved').toContain('same directory')
  })

  // A submodule's .git is a file pointing into the parent's .git/modules:
  // moved as it is, that link breaks, and .gitmodules still names the old path.
  test('a directory holding a submodule is refused, with git mv to move it', () => {
    write('vendor/lib/.git', 'gitdir: ../../.git/modules/lib\n')
    write('vendor/lib/lib.c', 'int x;\n')
    const parent = resolveMove('vendor', 'third_party', dir)
    expect('error' in parent ? parent.error : 'moved').toContain('git mv')
    const itself = resolveMove('vendor/lib', 'third_party/lib', dir)
    expect('error' in itself ? itself.error : 'moved').toContain('git mv')
  })
})
