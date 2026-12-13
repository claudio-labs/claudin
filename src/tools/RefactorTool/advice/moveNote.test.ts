import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  countImporters,
  refactorCall,
  renderMoveAdvice,
  renderMoveRefusal,
  resetNoteMemo,
  takeNoteMemo,
} from 'src/tools/RefactorTool/advice/moveNote.js'
import type { Resolvers } from 'src/tools/RefactorTool/references/index.js'
import type { CandidateFile, MoveContext, ReferenceEdit } from 'src/tools/RefactorTool/references/types.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function write(rel: string, body: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

/** Root-relative path strings naming a moved file, as an import; `see:` lines as a mention. */
const rootPaths: Resolvers = {
  path: {
    searchTerms: (ctx: MoveContext) => ctx.moves.map(move => relative(ctx.root, move.from)),
    references(file: CandidateFile, ctx: MoveContext) {
      const edits: ReferenceEdit[] = []
      for (const move of ctx.moves) {
        const before = relative(ctx.root, move.from)
        for (let at = file.source.indexOf(before); at >= 0; at = file.source.indexOf(before, at + 1)) {
          const kind = file.source.slice(Math.max(0, at - 4), at) === 'see:' ? 'mention' : 'import'
          edits.push({ file: file.absPath, offset: at, before, after: relative(ctx.root, move.to), kind })
        }
      }
      return { edits, skipped: [] }
    },
  },
  names: [],
}

const signal = new AbortController().signal

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-note-'))
  resetNoteMemo()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('countImporters', () => {
  test('counts the files that would be rewritten; mentions, the moved file and touched files do not count', async () => {
    const from = write('src/a.ts', "'src/a.ts'\n")
    write('src/one.ts', "import 'src/a.ts'\n")
    write('src/two.ts', "import 'src/a.ts'\n")
    write('docs/readme.md', 'see:src/a.ts\n')
    const touched = write('src/touched.ts', "import 'src/a.ts'\n")
    const counted = await countImporters([{ via: 'git mv', from, to: join(dir, 'lib/a.ts') }], {
      root: dir,
      resolvers: rootPaths,
      touched: [touched],
      abortSignal: signal,
    })
    expect(counted?.map(c => c.importers.map(path => relative(dir, path)))).toEqual([['src/one.ts', 'src/two.ts']])
  })

  test('a delete is counted too, and a file nobody imports is left out', async () => {
    const gone = write('src/gone.ts', '')
    const alone = write('src/alone.ts', '')
    write('src/user.ts', "import 'src/gone.ts'\n")
    const counted = await countImporters(
      [
        { via: 'rm', from: gone },
        { via: 'rm', from: alone },
      ],
      { root: dir, resolvers: rootPaths, abortSignal: signal },
    )
    expect(counted?.map(c => [relative(dir, c.change.from), c.importers.length])).toEqual([['src/gone.ts', 1]])
  })

  // A batch of moves reads the tree once (ferrous-dns: thirty `git mv` in one
  // Git call ran out the time budget one scan at a time), and each importer is
  // credited to the change whose name its old reference holds.
  test('a batch is counted in one scan, each importer credited to its change', async () => {
    const alpha = write('src/alpha.ts', '')
    const beta = write('src/beta.ts', '')
    write('src/one.ts', "import 'src/alpha.ts'\n")
    write('src/two.ts', "import 'src/beta.ts'\nimport 'src/alpha.ts'\n")
    const counted = await countImporters(
      [
        { via: 'git mv', from: alpha, to: join(dir, 'lib/alpha.ts') },
        { via: 'git mv', from: beta, to: join(dir, 'lib/beta.ts') },
      ],
      { root: dir, resolvers: rootPaths, abortSignal: signal },
    )
    expect(counted?.map(c => [relative(dir, c.change.from), c.importers.map(path => relative(dir, path))])).toEqual([
      ['src/alpha.ts', ['src/one.ts', 'src/two.ts']],
      ['src/beta.ts', ['src/two.ts']],
    ])
  })

  // `rm -rf dist` drew a note on the real #216 case: eight bench scripts run
  // dist/cli.mjs. A gitignored path is build output, regenerated, never moved.
  test('a gitignored path is not counted', async () => {
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
    write('.gitignore', 'dist/\n')
    const built = write('dist/cli.mjs', '')
    write('scripts/run.ts', "import 'dist/cli.mjs'\n")
    expect(
      await countImporters([{ via: 'rm', from: join(dir, 'dist') }], { root: dir, resolvers: rootPaths, abortSignal: signal }),
    ).toEqual([])
    // The same layout tracked, not ignored, still gets its count.
    write('.gitignore', '')
    const counted = await countImporters([{ via: 'rm', from: built }], { root: dir, resolvers: rootPaths, abortSignal: signal })
    expect(counted?.map(c => c.importers.map(path => relative(dir, path)))).toEqual([['scripts/run.ts']])
  })

  test('a path outside the root is not counted', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'refactor-note-outside-'))
    try {
      writeFileSync(join(outside, 'x.ts'), '')
      expect(
        await countImporters([{ via: 'mv', from: join(outside, 'x.ts'), to: join(outside, 'y.ts') }], {
          root: dir,
          resolvers: rootPaths,
          abortSignal: signal,
        }),
      ).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  // The scan reads its candidates in one synchronous loop, which a timer
  // cannot interrupt: `git mv src/tools src/toolz` in this repo held the
  // command 6.6 s against a 5 s budget, and still went on scanning after it.
  // What it read by then still makes the note, marked partial: `git mv
  // src/agent src/core` here had no note at all.
  test('a slow scan stops at the budget and hands back what it read', async () => {
    write('src/a.ts', 'export const a = 1\n')
    for (let i = 0; i < 20; i++) write(`src/user${i}.ts`, 'src/a.ts\n')
    let resolved = 0
    const slow: Resolvers = {
      path: {
        searchTerms: rootPaths.path.searchTerms,
        references(file: CandidateFile, ctx: MoveContext) {
          resolved++
          const until = Date.now() + 100
          while (Date.now() < until) {
            // a resolver busy on a large file
          }
          return rootPaths.path.references(file, ctx)
        },
      },
      names: [],
    }
    const params = { root: dir, resolvers: slow, abortSignal: signal, budgetMs: 250 }
    const started = Date.now()
    const counted = await countImporters([{ via: 'git mv', from: join(dir, 'src/a.ts'), to: join(dir, 'src/b.ts') }], params)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(resolved).toBeLessThan(10)
    expect(counted).toHaveLength(1)
    expect(counted![0]!.partial).toBe(true)
    expect(counted![0]!.importers.length).toBeGreaterThan(0)
    expect(counted![0]!.importers.length).toBeLessThan(20)
    expect(renderMoveAdvice(counted!, dir)).toContain('leaves at least')
  })
})

describe('the note', () => {
  const root = '/repo'
  const item = (to: string | undefined, importers: string[]) => ({
    change: { via: 'git mv' as const, from: '/repo/src/a/foo.ts', ...(to && { to }) },
    importers,
  })

  test('names the importers, the call filled in, and that it works after the move', () => {
    expect(renderMoveAdvice([item('/repo/src/b/foo.ts', ['/repo/src/x.ts', '/repo/src/y.ts', '/repo/src/z.ts', '/repo/src/w.ts'])], root)).toBe(
      [
        '`git mv` leaves 4 files importing src/a/foo.ts by its old path (src/x.ts, src/y.ts, src/z.ts and 1 more). Refactor moves it and rewrites them in one call: Refactor({"operation": "move", "from": "src/a/foo.ts", "to": "src/b/foo.ts"})',
        'Refactor also works after the move: it rewrites what still points at the old path.',
      ].join('\n'),
    )
  })

  test('a delete asks for the new path', () => {
    expect(renderMoveAdvice([item(undefined, ['/repo/src/x.ts'])], root).split('\n')[0]).toBe(
      '`git mv` deletes src/a/foo.ts, which 1 file still imports (src/x.ts). If it moved rather than went away, Refactor points them at its new place in one call: Refactor({"operation": "move", "from": "src/a/foo.ts", "to": "<its new path>"})',
    )
  })

  test('the refusal of refuse mode says how to run the command anyway', () => {
    const text = renderMoveRefusal([item('/repo/src/b/foo.ts', ['/repo/src/x.ts'])], root)
    expect(text).toContain('`git mv` would leave 1 file importing src/a/foo.ts by its old path (src/x.ts)')
    expect(text.endsWith('To run the command anyway, send it again unchanged.')).toBe(true)
  })

  test('the filled call validates as the tool input it names', () => {
    expect(JSON.parse(refactorCall({ via: 'mv', from: '/repo/a.ts', to: '/repo/b/a.ts' }, root).slice('Refactor('.length, -1))).toEqual({
      operation: 'move',
      from: 'a.ts',
      to: 'b/a.ts',
    })
  })

  // In the cross-CLI A/B a model sent moves one request at a time; a bulk
  // `git mv` now gets the one call that takes them all.
  test('two or more moves share one batch call, which validates as the tool input it names', () => {
    const moved = (from: string, to: string) => ({ change: { via: 'git mv' as const, from, to }, importers: ['/repo/src/x.ts'] })
    const text = renderMoveAdvice([moved('/repo/src/a.ts', '/repo/lib/a.ts'), moved('/repo/src/b.ts', '/repo/lib/b.ts')], root)
    const lines = text.split('\n')
    expect(lines[0]).toBe('`git mv` leaves 1 file importing src/a.ts by its old path (src/x.ts).')
    expect(lines[2]!.startsWith('Refactor moves them and rewrites every importer in one call: ')).toBe(true)
    const call = lines[2]!.slice(lines[2]!.indexOf('Refactor({'))
    expect(JSON.parse(call.slice('Refactor('.length, -1))).toEqual({
      operation: 'move',
      moves: [
        { from: 'src/a.ts', to: 'lib/a.ts' },
        { from: 'src/b.ts', to: 'lib/b.ts' },
      ],
    })
  })

  test('the memo gives each key one note', () => {
    expect(takeNoteMemo('git mv a b')).toBe(true)
    expect(takeNoteMemo('git mv a b')).toBe(false)
    expect(takeNoteMemo('git mv a c')).toBe(true)
  })
})
