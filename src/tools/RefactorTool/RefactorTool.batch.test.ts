// Refactor's batches end to end: many file moves in one call, a split into
// several siblings in one call, a list of renames in one call, and `reexport`
// on a file move — each through validateInput → checkPermissions → call, as
// the tool loop runs them.
//
// Why batches: in the cross-CLI A/B (2026-12-13) a model told to use Refactor
// sent the #216 split as eight calls one after another (same source file) and
// the #425 reorganisation as five rounds of calls with `git diff` between
// them; each request costs ~$0.012 at 50k of context.

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { RefactorTool } from 'src/tools/RefactorTool/RefactorTool.js'

// Fixture source, not a mock of this suite: split so the mockModuleTargets
// invariant, which reads `mock.module('…'` in test source, does not take it
// for one.
const MOCK_MODULE = 'mock.module'

const hasCargo = Bun.spawnSync(['cargo', '--version'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
const TSC = join(import.meta.dir, '../../../node_modules/.bin/tsc')

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function makeContext(): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'bypassPermissions' as const }
  return {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
    options: { tools: [] },
    getAppState: () => ({ toolPermissionContext }),
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): void {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8')

type Input = Parameters<typeof RefactorTool.call>[0]

/** One call as the tool loop runs it; the input is untyped so a batch shape the schema lacks still reaches the tool. */
async function refactor(raw: Record<string, unknown>): Promise<string> {
  const input = raw as unknown as Input
  const context = makeContext()
  return runWithCwdOverride(dir, async () => {
    const valid = await RefactorTool.validateInput!(input)
    if (!valid.result) throw new Error(valid.message)
    const decision = await RefactorTool.checkPermissions(input, context)
    if (decision.behavior !== 'allow') throw new Error(`not allowed: ${decision.behavior}`)
    const result = await RefactorTool.call(input, context, (async () => ({ behavior: 'allow' })) as never, {
      uuid: randomUUID(),
    } as never)
    const block = RefactorTool.mapToolResultToToolResultBlockParam(result.data, 'toolu_1')
    return String(block.content)
  })
}

/** Every file under `root`, relative path → text. */
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const abs = join(current, name)
      if (statSync(abs).isDirectory()) walk(abs)
      else out[relative(root, abs)] = readFileSync(abs, 'utf8')
    }
  }
  walk(root)
  return out
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-batch-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('the schema takes the batch forms', () => {
  test('moves, a split with a shared from, and renames each parse', () => {
    const schema = RefactorTool.inputSchema
    expect(schema.safeParse({ operation: 'move', moves: [{ from: 'a.ts', to: 'b.ts' }, { from: 'c/', to: 'd/' }] }).success).toBe(true)
    expect(
      schema.safeParse({ operation: 'move', from: 'a.ts', moves: [{ symbol: 'x, y', to: 'a/x.ts' }], reexport: true }).success,
    ).toBe(true)
    expect(schema.safeParse({ operation: 'rename', renames: [{ symbol: 'a', to: 'b' }] }).success).toBe(true)
  })

  test('the auto-mode classifier sees every path of a batch', () => {
    const seen = RefactorTool.toAutoClassifierInput({
      operation: 'move',
      moves: [
        { from: 'src/a.ts', to: 'lib/a.ts' },
        { from: 'src/b.ts', to: 'lib/b.ts' },
      ],
    } as never)
    for (const path of ['src/a.ts', 'lib/a.ts', 'src/b.ts', 'lib/b.ts']) expect(String(seen)).toContain(path)
    const renamed = RefactorTool.toAutoClassifierInput({
      operation: 'rename',
      renames: [
        { symbol: 'a', to: 'b' },
        { symbol: 'c', to: 'd' },
      ],
    } as never)
    expect(String(renamed)).toContain('a -> b')
    expect(String(renamed)).toContain('c -> d')
  })
})

describe('many file moves in one call', () => {
  beforeEach(() => {
    write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'src/*': ['./src/*'] } } }))
    write('src/util/format.ts', "import { pad } from './pad.js'\nexport const format = (s: string) => pad(s)\n")
    write('src/util/pad.ts', 'export const pad = (s: string) => ` ${s}`\n')
    write('src/util/clock.ts', 'export const now = () => 0\n')
    write('src/legacy/old.ts', 'export const old = 1\n')
    write(
      'src/main.ts',
      "import { format } from './util/format.js'\nimport { now } from './util/clock.js'\nimport { old } from './legacy/old.js'\nexport const v = [format('x'), now(), old]\n",
    )
  })

  test('two files and a directory move in one atomic batch, with every importer rewritten', async () => {
    const text = await refactor({
      operation: 'move',
      moves: [
        { from: 'src/util/format.ts', to: 'src/text/format.ts' },
        { from: 'src/util/clock.ts', to: 'src/time/clock.ts' },
        { from: 'src/legacy', to: 'src/archive/' },
      ],
    })
    expect(existsSync(join(dir, 'src/util/format.ts'))).toBe(false)
    expect(existsSync(join(dir, 'src/util/clock.ts'))).toBe(false)
    expect(existsSync(join(dir, 'src/legacy'))).toBe(false)
    expect(read('src/text/format.ts')).toContain("from '../util/pad.js'")
    expect(read('src/archive/legacy/old.ts')).toBe('export const old = 1\n')
    expect(read('src/main.ts')).toBe(
      "import { format } from './text/format.js'\nimport { now } from './time/clock.js'\nimport { old } from './archive/legacy/old.js'\nexport const v = [format('x'), now(), old]\n",
    )
    expect(text.split('\n')[0]).toBe('Moved 3 paths (3 files):')
    expect(text).toContain('  src/util/format.ts → src/text/format.ts')
    expect(text).toContain('  src/legacy → src/archive/legacy')
  })

  test('a destination another move lands under is a directory', async () => {
    await refactor({
      operation: 'move',
      moves: [
        { from: 'src/legacy', to: 'src/archive/legacy' },
        { from: 'src/util/clock.ts', to: 'src/archive' },
      ],
    })
    expect(read('src/archive/clock.ts')).toBe('export const now = () => 0\n')
    expect(read('src/main.ts')).toContain("from './archive/clock.js'")
  })

  test('a directory renamed to a new name keeps that meaning when another file lands inside it', async () => {
    await refactor({
      operation: 'move',
      moves: [
        { from: 'src/legacy', to: 'src/archive' },
        { from: 'src/util/clock.ts', to: 'src/archive/clock.ts' },
      ],
    })
    expect(read('src/archive/old.ts')).toBe('export const old = 1\n')
    expect(read('src/archive/clock.ts')).toBe('export const now = () => 0\n')
    expect(read('src/main.ts')).toContain("from './archive/old.js'")
    expect(read('src/main.ts')).toContain("from './archive/clock.js'")
  })

  test('a source named twice is refused, nothing written', async () => {
    await expect(
      refactor({
        operation: 'move',
        moves: [
          { from: 'src/util/clock.ts', to: 'src/a/clock.ts' },
          { from: 'src/util/clock.ts', to: 'src/b/clock.ts' },
        ],
      }),
    ).rejects.toThrow(/src\/util\/clock\.ts.*twice/)
    expect(existsSync(join(dir, 'src/util/clock.ts'))).toBe(true)
  })

  test('a source inside another source is refused', async () => {
    await expect(
      refactor({
        operation: 'move',
        moves: [
          { from: 'src/util', to: 'lib/' },
          { from: 'src/util/clock.ts', to: 'src/time/clock.ts' },
        ],
      }),
    ).rejects.toThrow(/inside/)
  })

  test('a destination inside another source (a chain) is refused', async () => {
    await expect(
      refactor({
        operation: 'move',
        moves: [
          { from: 'src/util/clock.ts', to: 'src/legacy/clock.ts' },
          { from: 'src/legacy', to: 'src/archive/' },
        ],
      }),
    ).rejects.toThrow(/chain|another move/)
  })

  test('two moves to one destination are refused', async () => {
    await expect(
      refactor({
        operation: 'move',
        moves: [
          { from: 'src/util/clock.ts', to: 'src/x.ts' },
          { from: 'src/legacy/old.ts', to: 'src/x.ts' },
        ],
      }),
    ).rejects.toThrow(/same destination|both land/)
  })

  test('a batch where some moves already happened and some did not is refused, naming them', async () => {
    mkdirSync(join(dir, 'src/time'))
    writeFileSync(join(dir, 'src/time/clock.ts'), read('src/util/clock.ts'))
    rmSync(join(dir, 'src/util/clock.ts'))
    await expect(
      refactor({
        operation: 'move',
        moves: [
          { from: 'src/util/clock.ts', to: 'src/time/clock.ts' },
          { from: 'src/util/format.ts', to: 'src/text/format.ts' },
        ],
      }),
    ).rejects.toThrow(/already moved.*src\/util\/clock\.ts/s)
  })

  test('files and declarations in one batch are refused with the two calls that work', async () => {
    write('src/big.ts', 'export function alpha() {\n  return 1\n}\n')
    await expect(
      refactor({
        operation: 'move',
        moves: [
          { from: 'src/util/clock.ts', to: 'src/time/clock.ts' },
          { symbol: 'alpha', from: 'src/big.ts', to: 'src/alpha.ts' },
        ],
      }),
    ).rejects.toThrow(/files and declarations/)
  })
})

const BIG = [
  'export function alpha() {',
  '  return beta() + 1',
  '}',
  '',
  'export function beta() {',
  '  return 2',
  '}',
  '',
  'export const gamma = 3',
  '',
  'export function delta() {',
  '  return gamma',
  '}',
  '',
  'export const keep = 4',
  '',
].join('\n')

const USE = "import { alpha, beta, delta, gamma, keep } from './big.js'\nexport const all = [alpha(), beta(), gamma, delta(), keep]\n"

const SPLIT = [
  { symbol: 'alpha', to: 'src/big/alpha.ts' },
  { symbol: 'beta', to: 'src/big/beta.ts' },
  { symbol: 'gamma, delta', to: 'src/big/gd.ts' },
]

describe('a glob, and a directory emptied by a batch', () => {
  test("migrations/*.sql into migrations/sqlite: the files move, and so do the directory's own references", async () => {
    write('migrations/001_init.sql', 'create table a (id int);\n')
    write('migrations/002_users.sql', 'create table b (id int);\n')
    write('Dockerfile', 'FROM scratch\nCOPY migrations /app/migrations\n')
    write('docs/db.md', 'The schema is in [the migrations](../migrations/).\n')

    const text = await refactor({ operation: 'move', from: 'migrations/*.sql', to: 'migrations/sqlite' })

    expect(read('migrations/sqlite/001_init.sql')).toBe('create table a (id int);\n')
    expect(existsSync(join(dir, 'migrations/001_init.sql'))).toBe(false)
    expect(read('Dockerfile')).toBe('FROM scratch\nCOPY migrations/sqlite /app/migrations\n')
    expect(read('docs/db.md')).toBe('The schema is in [the migrations](../migrations/sqlite/).\n')
    expect(text.split('\n')[0]).toBe('Moved 2 paths (2 files):')
  })
})

describe('a split into several files in one call', () => {
  beforeEach(() => {
    write('src/big.ts', BIG)
    write('src/use.ts', USE)
  })

  test('writes the tree that the same moves made one call at a time write', async () => {
    const batchDir = dir
    await refactor({ operation: 'move', from: 'src/big.ts', moves: SPLIT, reexport: true })
    const batch = treeOf(batchDir)

    dir = mkdtempSync(join(tmpdir(), 'refactor-batch-seq-'))
    try {
      write('src/big.ts', BIG)
      write('src/use.ts', USE)
      for (const entry of SPLIT) {
        await refactor({ operation: 'move', symbol: entry.symbol, from: 'src/big.ts', to: entry.to, reexport: true })
      }
      expect(batch).toEqual(treeOf(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
      dir = batchDir
    }
    // The importer the split promised to keep is untouched.
    expect(read('src/use.ts')).toBe(USE)
  })

  test('without reexport the importer follows every step, as calls one at a time leave it', async () => {
    const batchDir = dir
    await refactor({ operation: 'move', from: 'src/big.ts', moves: SPLIT })
    const batch = treeOf(batchDir)

    dir = mkdtempSync(join(tmpdir(), 'refactor-batch-seq-'))
    try {
      write('src/big.ts', BIG)
      write('src/use.ts', USE)
      for (const entry of SPLIT) await refactor({ operation: 'move', symbol: entry.symbol, from: 'src/big.ts', to: entry.to })
      expect(batch).toEqual(treeOf(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
      dir = batchDir
    }
    expect(read('src/use.ts')).toContain("from './big/alpha.js'")
    expect(read('src/use.ts')).toContain("from './big/gd.js'")
    expect(tscErrors()).toBe('')
  })

  test('the result names each sibling and says the source exports what it did', async () => {
    const text = await refactor({ operation: 'move', from: 'src/big.ts', moves: SPLIT, reexport: true })
    expect(text).toContain('alpha: src/big.ts → src/big/alpha.ts')
    expect(text).toContain('gamma, delta: src/big.ts → src/big/gd.ts')
    expect(text).toContain('src/big.ts still exports the same 5 names (4 from its new siblings)')
  })

  test('the moved code compiles where it landed', async () => {
    await refactor({ operation: 'move', from: 'src/big.ts', moves: SPLIT, reexport: true })
    expect(tscErrors()).toBe('')
  })

  test('exclude across several declaration entries is refused', async () => {
    await expect(
      refactor({ operation: 'move', from: 'src/big.ts', moves: SPLIT, exclude: ['s01'], sitesToken: 'abc' }),
    ).rejects.toThrow(/exclude/)
  })
})

describe('several renames in one call', () => {
  beforeEach(() => {
    write('src/a.ts', 'export function readForeign() {\n  return 1\n}\n\nexport function setForeign() {}\n')
    write('src/b.ts', "import { readForeign, setForeign } from './a.js'\nsetForeign()\nexport const v = readForeign()\n")
  })

  test('renames every pair in one atomic write and one result', async () => {
    const text = await refactor({
      operation: 'rename',
      renames: [
        { symbol: 'readForeign', to: 'readHarness' },
        { symbol: 'setForeign', to: 'setHarness' },
      ],
    })
    expect(read('src/a.ts')).toBe('export function readHarness() {\n  return 1\n}\n\nexport function setHarness() {}\n')
    expect(read('src/b.ts')).toBe("import { readHarness, setHarness } from './a.js'\nsetHarness()\nexport const v = readHarness()\n")
    expect(text).toContain('readForeign → readHarness')
    expect(text).toContain('setForeign → setHarness')
    expect(text).toContain('6 site(s) in 2 file(s)')
  })

  test('a preview numbers every pair in one list, and exclude drops one site of either', async () => {
    const renames = [
      { symbol: 'readForeign', to: 'readHarness' },
      { symbol: 'setForeign', to: 'setHarness' },
    ]
    const preview = await refactor({ operation: 'rename', renames, mode: 'preview' })
    expect(preview).toContain('2 identifiers, 6 site(s) across 2 file(s)')
    expect(preview).toContain('"readForeign" → "readHarness"')
    expect(preview).toContain('"setForeign" → "setHarness"')
    const ids = [...preview.matchAll(/\bs\d{2}\b/g)].map(m => m[0])
    expect(new Set(ids).size).toBe(6)
    // The site of setForeign() in b.ts, the call on its second line.
    const callId = /(s\d{2})\s+:2\s+setForeign\(\)/.exec(preview)![1]!
    const sitesToken = /sitesToken: (\w+)/.exec(preview)![1]!
    expect(preview.match(/sitesToken:/g)).toHaveLength(1)
    await refactor({ operation: 'rename', renames, exclude: [callId], sitesToken })
    expect(read('src/b.ts')).toBe("import { readHarness, setHarness } from './a.js'\nsetForeign()\nexport const v = readHarness()\n")
  })

  test('a symbol named twice, a chain, and two names into one are refused', async () => {
    await expect(
      refactor({ operation: 'rename', renames: [{ symbol: 'readForeign', to: 'a' }, { symbol: 'readForeign', to: 'b' }] }),
    ).rejects.toThrow(/twice/)
    await expect(
      refactor({ operation: 'rename', renames: [{ symbol: 'readForeign', to: 'setForeign' }, { symbol: 'setForeign', to: 'c' }] }),
    ).rejects.toThrow(/chain|another entry/)
    await expect(
      refactor({ operation: 'rename', renames: [{ symbol: 'readForeign', to: 'x' }, { symbol: 'setForeign', to: 'x' }] }),
    ).rejects.toThrow(/same name|both become/)
    expect(read('src/a.ts')).toContain('readForeign')
  })
})

/** tsc over the fixture: '' when it compiles. */
function tscErrors(): string {
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        module: 'esnext',
        moduleResolution: 'bundler',
        target: 'es2022',
        strict: true,
        noEmit: true,
        types: [],
      },
      include: ['src'],
    }),
  )
  const run = Bun.spawnSync([TSC, '-p', join(dir, 'tsconfig.json')], { cwd: dir })
  return run.stdout.toString() + run.stderr.toString()
}

describe('reexport on a file move keeps the old path importable', () => {
  test('TS: a stub re-exports the new place, importers stay, mocks follow the real module', async () => {
    write('src/util/format.ts', 'export const format = (s: string) => s\nexport default format\n')
    write('src/main.ts', "import format, { format as f } from './util/format.js'\nexport const v = [format('x'), f('y')]\n")
    write(
      'src/main.test.ts',
      `declare const mock: { module(spec: string, factory: () => unknown): void }\n${MOCK_MODULE}('./util/format.js', () => ({ format: () => '' }))\n`,
    )
    write('docs/notes.md', 'The formatter lives in src/util/format.ts.\n')

    const text = await refactor({
      operation: 'move',
      moves: [{ from: 'src/util/format.ts', to: 'src/text/format.ts' }],
      reexport: true,
    })

    expect(read('src/text/format.ts')).toBe('export const format = (s: string) => s\nexport default format\n')
    expect(read('src/util/format.ts')).toBe("export * from '../text/format.js'\nexport { default } from '../text/format.js'\n")
    expect(read('src/main.ts')).toBe("import format, { format as f } from './util/format.js'\nexport const v = [format('x'), f('y')]\n")
    expect(read('src/main.test.ts')).toContain(`${MOCK_MODULE}('./text/format.js'`)
    expect(read('docs/notes.md')).toBe('The formatter lives in src/text/format.ts.\n')
    expect(text).toContain('src/util/format.ts')
    expect(text).toMatch(/re-exports? .*src\/text\/format\.ts/)
    expect(tscErrors()).toBe('')
  })

  test('a case-only rename cannot keep its old name, nothing written', async () => {
    write('src/util/Format.ts', 'export const format = 1\n')
    write('src/main.ts', "import { format } from './util/Format.js'\nexport const v = format\n")
    await expect(
      refactor({ operation: 'move', from: 'src/util/Format.ts', to: 'src/util/format.ts', reexport: true }),
    ).rejects.toThrow(/only changes case/)
    expect(read('src/util/Format.ts')).toBe('export const format = 1\n')
  })

  test('TS: no stub for a moved file nothing outside the move imports', async () => {
    write('src/util/lonely.ts', 'export const lonely = 1\n')
    await refactor({ operation: 'move', moves: [{ from: 'src/util/lonely.ts', to: 'src/text/lonely.ts' }], reexport: true })
    expect(existsSync(join(dir, 'src/util/lonely.ts'))).toBe(false)
    expect(read('src/text/lonely.ts')).toBe('export const lonely = 1\n')
  })

  describe.skipIf(!hasCargo)('Rust', () => {
    test('the old parent re-exports the moved module, its users untouched, and the crate builds', async () => {
      write('Cargo.toml', '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n')
      write('src/lib.rs', 'pub mod other;\npub mod repositories;\n')
      write('src/repositories/mod.rs', 'pub mod client;\n\npub use client::Client;\n')
      write('src/repositories/client.rs', 'pub struct Client;\n')
      write('src/other.rs', 'use crate::repositories::client::Client;\n\npub fn make() -> Client {\n    Client\n}\n')

      await refactor({
        operation: 'move',
        moves: [{ from: 'src/repositories/client.rs', to: 'src/persistence/client.rs' }],
        reexport: true,
      })

      expect(read('src/repositories/mod.rs')).toBe('pub use crate::persistence::client;\n\npub use client::Client;\n')
      expect(read('src/other.rs')).toBe('use crate::repositories::client::Client;\n\npub fn make() -> Client {\n    Client\n}\n')
      expect(read('src/persistence/client.rs')).toBe('pub struct Client;\n')
      expect(read('src/lib.rs')).toMatch(/pub mod persistence;/)
      const check = Bun.spawnSync(['nice', '-n', '19', 'cargo', 'check', '-q', '-j', '2', '--offline'], {
        cwd: dir,
        env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') },
      })
      expect(check.stderr.toString()).toBe('')
      expect(check.exitCode).toBe(0)
    })

    test('a module renamed on the way keeps its old name through `as`', async () => {
      write('Cargo.toml', '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n')
      write('src/lib.rs', 'pub mod repositories;\n')
      write('src/repositories/mod.rs', 'pub mod client_row_mapper;\n')
      write('src/repositories/client_row_mapper.rs', 'pub fn map() {}\n')
      write('src/use_it.rs', 'pub fn go() {\n    crate::repositories::client_row_mapper::map();\n}\n')
      write('src/lib.rs', 'pub mod repositories;\npub mod use_it;\n')

      await refactor({
        operation: 'move',
        moves: [{ from: 'src/repositories/client_row_mapper.rs', to: 'src/persistence/client_sql.rs' }],
        reexport: true,
      })

      expect(read('src/repositories/mod.rs')).toBe('pub use crate::persistence::client_sql as client_row_mapper;\n')
      expect(read('src/use_it.rs')).toContain('crate::repositories::client_row_mapper::map();')
      const check = Bun.spawnSync(['nice', '-n', '19', 'cargo', 'check', '-q', '-j', '2', '--offline'], {
        cwd: dir,
        env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') },
      })
      expect(check.stderr.toString()).toBe('')
      expect(check.exitCode).toBe(0)
    })
  })
})

// What the model checked by hand after a move (cross-CLI A/B, 2026-12-13): it
// read the created mod.rs with `cat`, diffed lib.rs and mod.rs, and scrolled an
// 80-line headline for one glob. The result now says each of those.
describe('the result shows what the model went to look at', () => {
  test('a created module file is shown whole, and each declaration line rewritten', async () => {
    write('Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n')
    write('src/lib.rs', 'pub mod net;\npub mod util;\n')
    write('src/net/mod.rs', 'pub fn connect() {}\n')
    write('src/util.rs', 'pub fn trim() {}\n')
    const text = await refactor({ operation: 'move', from: 'src/util.rs', to: 'src/infra/tools/util.rs' })
    expect(text).toContain('Created src/infra/tools/mod.rs:\n  pub mod util;\nCreated src/infra/mod.rs:\n  pub mod tools;')
    expect(text).toContain('  src/lib.rs  2 declaration\n    + pub mod infra;\n    − pub mod util;')
  })

  test('files moved between the same two directories under their own names read as one line', async () => {
    for (const n of [1, 2, 3, 4, 5]) write(`db/00${n}.sql`, '')
    const text = await refactor({ operation: 'move', from: 'db/*.sql', to: 'db/sqlite/' })
    expect(text).toContain('  5 files from db/ → db/sqlite/: 001.sql, 002.sql, 003.sql, 004.sql, 005.sql')
    expect(text).not.toContain('db/001.sql → db/sqlite/001.sql')
  })

  test('a declaration two entries name is refused, naming the entry that moves it', async () => {
    write('src/m.ts', 'export const a = 1\nexport const b = 2\n')
    const error = await refactor({
      operation: 'move',
      from: 'src/m.ts',
      moves: [
        { symbol: 'a', to: 'src/x.ts' },
        { symbol: 'a, b', to: 'src/y.ts' },
      ],
    }).then(
      () => 'moved',
      (e: Error) => e.message,
    )
    expect(error).toContain('entry 1')
    expect(error).toContain('src/x.ts')
  })
})

// The barrel re-exports the sibling an earlier move made, and that sibling read
// a name a later move took through the barrel: barrel → sibling → barrel, a
// circle the #216 split left in several siblings, which a `const` read at load
// time turns into a ReferenceError. The sibling imports the name's new file.
describe('a split with reexport leaves no import circle through the barrel', () => {
  const barrel = 'export function helper() {\n  return 1\n}\n\nexport function plan() {\n  return helper()\n}\n'

  test('in one batch', async () => {
    write('src/setup.ts', barrel)
    await refactor({
      operation: 'move',
      from: 'src/setup.ts',
      moves: [
        { symbol: 'plan', to: 'src/setup/plan.ts' },
        { symbol: 'helper', to: 'src/setup/helper.ts' },
      ],
      reexport: true,
    })
    expect(read('src/setup/plan.ts')).toContain("from './helper.js'")
    expect(read('src/setup/plan.ts')).not.toContain('setup.js')
  })

  test('in two calls', async () => {
    write('src/setup.ts', barrel)
    await refactor({ operation: 'move', symbol: 'plan', from: 'src/setup.ts', to: 'src/setup/plan.ts', reexport: true })
    await refactor({ operation: 'move', symbol: 'helper', from: 'src/setup.ts', to: 'src/setup/helper.ts', reexport: true })
    expect(read('src/setup/plan.ts')).toContain("from './helper.js'")
    expect(read('src/setup/plan.ts')).not.toContain('setup.js')
  })
})

// The Kotlin adapter listed the source's directory on disk for the old
// package's other files: inside a batch, a sibling an earlier entry created is
// only in the draft, so a later entry's code using a name moved there lost its
// import (sequential calls, with the sibling on disk, kept it).
describe('a Kotlin split reads the files earlier entries made', () => {
  const UTIL = 'package com.acme.util\n\nfun trim(s: String) = s.trim()\n\nfun shout(s: String) = trim(s).uppercase()\n\nfun keep() = 1\n'
  const KT = 'src/main/kotlin/com/acme'
  const ENTRIES = [
    { symbol: 'trim', to: `${KT}/util/Strings.kt` },
    { symbol: 'shout', to: `${KT}/text/Shout.kt` },
  ]

  test('a name moved to a new sibling is imported by the entry after it, as in two calls', async () => {
    const batchDir = dir
    write(`${KT}/util/Util.kt`, UTIL)
    await refactor({ operation: 'move', from: `${KT}/util/Util.kt`, moves: ENTRIES })
    const batch = treeOf(batchDir)
    expect(read(`${KT}/text/Shout.kt`)).toContain('import com.acme.util.trim')

    dir = mkdtempSync(join(tmpdir(), 'refactor-batch-seq-'))
    try {
      write(`${KT}/util/Util.kt`, UTIL)
      for (const entry of ENTRIES) await refactor({ operation: 'move', symbol: entry.symbol, from: `${KT}/util/Util.kt`, to: entry.to })
      expect(batch).toEqual(treeOf(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
      dir = batchDir
    }
  })
})

// The Go adapter listed package directories on disk the same way: a file an
// earlier entry made in the old package was missed when a later entry checked
// what its moved code still uses there.
describe('a Go split reads the files earlier entries made', () => {
  test('a later entry sees the file an earlier one made in the old package', async () => {
    write('go.mod', 'module example.com/demo\n\ngo 1.22\n')
    write('internal/util/util.go', 'package util\n\nfunc A() int { return 1 }\n\nfunc B() int { return A() }\n')
    const batch = await refactor({
      operation: 'move',
      from: 'internal/util/util.go',
      moves: [
        { symbol: 'A', to: 'internal/util/a.go' },
        { symbol: 'B', to: 'internal/text/b.go' },
      ],
    }).then(
      () => 'moved',
      (e: Error) => e.message,
    )
    expect(batch).toContain('which stay in package util')
  })
})
