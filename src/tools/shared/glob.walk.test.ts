import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import * as ripgrep from 'src/shared/fs/ripgrep.js'
import type { ToolPermissionContext } from 'src/tools/Tool.js'
import { glob, type GlobOptions, rebaseAnchoredPattern } from 'src/tools/shared/glob.js'

// How far ripgrep walks for an anchored pattern. The cases are the three
// Globs that timed out after 20 s in ferrous-dns sub-agents (2026-11-08/09):
// from the repo root ripgrep walked the 101G `target/` before it could answer.
// The results never changed — the walk did — so these tests watch the walk
// itself (the directory ripgrep runs in, and its --max-depth) as well as the
// paths that come back.

const permissionContext = {
  mode: 'default',
  additionalWorkingDirectories: new Map(),
  alwaysAllowRules: {},
  alwaysDenyRules: {},
  alwaysAskRules: {},
  isBypassPermissionsModeAvailable: true,
} as unknown as ToolPermissionContext

type Walk = { cwd: string | undefined; maxDepth: number | undefined }

let root: string
let walks: Walk[]
const realRipGrep = ripgrep.ripGrepWithStatus

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'glob-walk-'))
  const files = [
    'migrations/20261106_doh_ids.sql',
    'migrations/20261108_doh_client_id.sql',
    'migrations/old/20250101_init.sql',
    'crates/application/src/use_cases/client_subnets/mod.rs',
    'crates/application/src/use_cases/client_subnets/list.rs',
    'crates/application/src/use_cases/client_subnets/deep/inner.rs',
    'crates/infrastructure/src/repositories/query_log_repository/reader.rs',
    'crates/infrastructure/src/repositories/query_log_repository/rollup/writer.rs',
    'crates/infrastructure/src/lib.rs',
    // The decoy: what a build tree holds, the same names one level down.
    'target/debug/migrations/20261106_doh_ids.sql',
    'target/debug/crates/application/src/use_cases/client_subnets/mod.rs',
    'target/debug/crates/infrastructure/src/repositories/query_log_repository/reader.rs',
    'web/app.ts',
    'web/deep/view.ts',
  ]
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), 'x')
  }
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

afterEach(() => {
  ;(ripgrep.ripGrepWithStatus as unknown as { mockRestore?: () => void }).mockRestore?.()
})

async function run(pattern: string, options: Partial<GlobOptions> = {}): Promise<string[]> {
  walks = []
  spyOn(ripgrep, 'ripGrepWithStatus').mockImplementation(async (args, target, signal, opts) => {
    const at = args.indexOf('--max-depth')
    walks.push({ cwd: opts?.cwd, maxDepth: at >= 0 ? Number(args[at + 1]) : undefined })
    return realRipGrep(args, target, signal, opts)
  })
  const { files } = await glob(
    pattern,
    root,
    { limit: 100, offset: 0, sort: 'path', ...options },
    new AbortController().signal,
    permissionContext,
  )
  return files.map(f => f.slice(root.length + 1))
}

describe('the census patterns walk from their literal base', () => {
  test('b9606a6b 11-08: crates/…/client_subnets/*.rs reads one directory', async () => {
    expect(await run('crates/application/src/use_cases/client_subnets/*.rs')).toEqual([
      'crates/application/src/use_cases/client_subnets/list.rs',
      'crates/application/src/use_cases/client_subnets/mod.rs',
    ])
    expect(walks).toEqual([
      { cwd: join(root, 'crates/application/src/use_cases/client_subnets'), maxDepth: 1 },
    ])
  })

  test('30177640 11-09: crates/…/query_log_repository/**/*.rs walks only that subtree', async () => {
    expect(await run('crates/infrastructure/src/repositories/query_log_repository/**/*.rs')).toEqual([
      'crates/infrastructure/src/repositories/query_log_repository/reader.rs',
      'crates/infrastructure/src/repositories/query_log_repository/rollup/writer.rs',
    ])
    expect(walks).toEqual([
      { cwd: join(root, 'crates/infrastructure/src/repositories/query_log_repository'), maxDepth: undefined },
    ])
  })

  test('30177640 11-09: migrations/*.sql reads migrations/ and nothing below it', async () => {
    expect(await run('migrations/*.sql')).toEqual([
      'migrations/20261106_doh_ids.sql',
      'migrations/20261108_doh_client_id.sql',
    ])
    expect(walks).toEqual([{ cwd: join(root, 'migrations'), maxDepth: 1 }])
  })

  test('the same bound holds when the caller respects .gitignore', async () => {
    expect(await run('migrations/*.sql', { respectGitignore: true })).toEqual([
      'migrations/20261106_doh_ids.sql',
      'migrations/20261108_doh_client_id.sql',
    ])
    expect(walks).toEqual([{ cwd: join(root, 'migrations'), maxDepth: 1 }])
  })
})

describe('what must not change', () => {
  test('a pattern with no slash still matches at any depth, from the root', async () => {
    expect(await run('*.ts')).toEqual(['web/app.ts', 'web/deep/view.ts'])
    expect(walks).toEqual([{ cwd: root, maxDepth: undefined }])
  })

  test('maxDepth still counts from the root the caller named', async () => {
    expect(await run('crates/**/*.rs', { maxDepth: 4 })).toEqual(['crates/infrastructure/src/lib.rs'])
    expect(await run('crates/application/src/*.rs', { maxDepth: 2 })).toEqual([])
  })

  test('an exclude written from the root still applies under the base', async () => {
    expect(await run('crates/**/*.rs', { exclude: ['crates/application/**'] })).toEqual([
      'crates/infrastructure/src/lib.rs',
      'crates/infrastructure/src/repositories/query_log_repository/reader.rs',
      'crates/infrastructure/src/repositories/query_log_repository/rollup/writer.rs',
    ])
  })

  test('a directory listing under a base', async () => {
    expect(await run('crates/*/src', { type: 'dir' })).toEqual([
      'crates/application/src',
      'crates/infrastructure/src',
    ])
  })

  test('a base that does not exist matches nothing', async () => {
    expect(await run('crates/nope/*.rs')).toEqual([])
  })
})

describe('rebaseAnchoredPattern', () => {
  test('the census patterns start at their literal directories', () => {
    expect(rebaseAnchoredPattern('migrations/*.sql', {})).toEqual({
      baseDir: 'migrations',
      pattern: '*.sql',
      empty: false,
    })
    expect(
      rebaseAnchoredPattern('crates/infrastructure/src/repositories/query_log_repository/**/*.rs', {}),
    ).toEqual({
      baseDir: 'crates/infrastructure/src/repositories/query_log_repository',
      pattern: '**/*.rs',
      empty: false,
    })
  })

  test('walks from the root when there is nothing literal to start from', () => {
    expect(rebaseAnchoredPattern('*.ts', {})).toBeNull()
    expect(rebaseAnchoredPattern('**/node_modules/x', {})).toBeNull()
    expect(rebaseAnchoredPattern('*/src/*.ts', {})).toBeNull()
    expect(rebaseAnchoredPattern('../sibling/*.ts', {})).toBeNull()
  })

  test('maxDepth loses the base, and stops being reachable at zero', () => {
    expect(rebaseAnchoredPattern('crates/a/*.rs', { maxDepth: 4 })).toMatchObject({ maxDepth: 2, empty: false })
    expect(rebaseAnchoredPattern('crates/a/*.rs', { maxDepth: 2 })).toMatchObject({ maxDepth: 0, empty: true })
  })

  test('excludes are re-anchored, kept, or make it decline', () => {
    expect(
      rebaseAnchoredPattern('crates/**/*.rs', { exclude: ['crates/application/**', 'target', '**/gen/**'] }),
    ).toMatchObject({ exclude: ['application/**', 'target', '**/gen/**'] })
    // An exclude anchored somewhere else might still have matched under the
    // base (`*/application/**`): this declines rather than guess.
    expect(rebaseAnchoredPattern('crates/**/*.rs', { exclude: ['*/application/**'] })).toBeNull()
  })
})

// A repository's own .git directory. The walk is --no-ignore --hidden, so
// `**/HEAD` used to come back as eight paths under .git and none the caller
// wanted (2026-11-11). Its own root, so no other suite's walk sees a .git.
describe('.git stays out of a listing that did not ask for it', () => {
  let repo: string

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'glob-dotgit-'))
    for (const file of ['.git/HEAD', '.git/logs/HEAD', '.git/refs/heads/main', 'docs/HEAD', 'vendor/lib/.git/HEAD', 'src/a.ts']) {
      mkdirSync(dirname(join(repo, file)), { recursive: true })
      writeFileSync(join(repo, file), 'x')
    }
  })

  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  async function list(pattern: string, dir = repo): Promise<string[]> {
    const { files } = await glob(
      pattern,
      dir,
      { limit: 100, offset: 0, sort: 'path' },
      new AbortController().signal,
      permissionContext,
    )
    return files.map(f => f.slice(repo.length + 1))
  }

  test('a pattern that does not name .git lists nothing inside one', async () => {
    expect(await list('**/HEAD')).toEqual(['docs/HEAD'])
    expect(await list('**/*')).toEqual(['docs/HEAD', 'src/a.ts'])
  })

  test('a pattern that names .git still reaches it', async () => {
    expect(await list('.git/HEAD')).toEqual(['.git/HEAD'])
    expect(await list('**/.git/HEAD')).toEqual(['.git/HEAD', 'vendor/lib/.git/HEAD'])
  })

  test('a search that starts inside .git lists it', async () => {
    expect(await list('**/HEAD', join(repo, '.git'))).toEqual(['.git/HEAD', '.git/logs/HEAD'])
  })
})
