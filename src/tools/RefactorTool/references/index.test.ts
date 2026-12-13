import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  MAX_REFERENCES,
  mergeEdits,
  observedDisk,
  type PathResolver,
  scanReferences,
} from 'src/tools/RefactorTool/references/index.js'
import type {
  CandidateFile,
  MoveContext,
  NameAdapter,
  ReferenceEdit,
} from 'src/tools/RefactorTool/references/types.js'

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

function context(moves: Array<[string, string]>): MoveContext {
  const pairs = moves.map(([from, to]) => ({ from: join(dir, from), to: join(dir, to) }))
  return {
    root: dir,
    moves: pairs,
    destinationOf: new Map(pairs.map(p => [p.from, p.to])),
    movedDirs: new Map(),
    fileExists: () => true,
    dirExists: () => true,
    readConfig: () => null,
  }
}

/** Rewrites every occurrence of the literal `OLD` into `NEW`, and records which files it read. */
function literalResolver(read: string[]): PathResolver {
  return {
    searchTerms: () => ['OLD'],
    references(file: CandidateFile) {
      read.push(file.absPath)
      const edits: ReferenceEdit[] = []
      for (let at = file.source.indexOf('OLD'); at >= 0; at = file.source.indexOf('OLD', at + 3)) {
        edits.push({ file: file.absPath, offset: at, before: 'OLD', after: 'NEW', kind: 'path' })
      }
      return { edits, skipped: [] }
    },
  }
}

function scan(ctx: MoveContext, path: PathResolver, names: NameAdapter[] = [], scope?: string) {
  return scanReferences({
    ctx,
    resolvers: { path, names },
    physicalPath: identity => identity,
    identityOf: physical => physical,
    ...(scope !== undefined && { scope }),
    abortSignal: new AbortController().signal,
    encodingOf: () => undefined,
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-scan-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('scanReferences', () => {
  test('reads only the files holding a search term, and always the moved files', async () => {
    write('src/a.ts', 'OLD\n')
    write('src/b.ts', 'nothing here\n')
    const moved = write('src/moved.ts', 'plain\n')
    const read: string[] = []
    const result = await scan(context([['src/moved.ts', 'lib/moved.ts']]), literalResolver(read))
    expect(read.sort()).toEqual([join(dir, 'src/a.ts'), moved].sort())
    expect(result.edits).toEqual([{ file: join(dir, 'src/a.ts'), offset: 0, before: 'OLD', after: 'NEW', kind: 'path' }])
    expect(result.sources.get(join(dir, 'src/a.ts'))).toBe('OLD\n')
  })

  test('scope narrows the files searched', async () => {
    write('src/a.ts', 'OLD\n')
    write('docs/a.md', 'OLD\n')
    const result = await scan(context([]), literalResolver([]), [], 'src/**')
    expect(result.edits.map(e => e.file)).toEqual([join(dir, 'src/a.ts')])
  })

  test('a name adapter reads the files it applies to, and its structural edits join in', async () => {
    write('src/lib.rs', 'mod OLD;\n')
    const adapter: NameAdapter = {
      id: 'fake',
      appliesTo: file => file.absPath.endsWith('.rs'),
      searchTerms: () => ['mod'],
      references: file => ({
        edits: [{ file: file.absPath, offset: 0, before: 'mod', after: 'pub mod', kind: 'declaration' }],
        skipped: [],
      }),
      structural: () => ({ edits: [], skipped: [], created: [{ absPath: join(dir, 'src/new/mod.rs'), content: '' }] }),
    }
    const result = await scan(context([]), literalResolver([]), [adapter])
    expect(result.edits.map(e => e.after).sort()).toEqual(['NEW', 'pub mod'])
    expect(result.created).toEqual([{ absPath: join(dir, 'src/new/mod.rs'), content: '' }])
  })

  test('past the reference limit, the move is refused', async () => {
    write('src/a.ts', 'OLD '.repeat(MAX_REFERENCES + 1))
    await expect(scan(context([]), literalResolver([]))).rejects.toThrow('over the limit')
  })
})

describe('mergeEdits', () => {
  const edit = (offset: number, before: string, after: string): ReferenceEdit => ({
    file: '/f',
    offset,
    before,
    after,
    kind: 'import',
  })

  test('drops an exact duplicate', () => {
    expect(mergeEdits([edit(0, 'a', 'b'), edit(0, 'a', 'b')])).toEqual({ edits: [edit(0, 'a', 'b')], skipped: [] })
  })

  test('the first of two overlapping rewrites wins, the other is listed', () => {
    const { edits, skipped } = mergeEdits([edit(0, 'abc', 'x'), edit(1, 'bc', 'y')])
    expect(edits).toEqual([edit(0, 'abc', 'x')])
    expect(skipped).toEqual([
      { file: '/f', offset: 1, text: 'bc', reason: 'another rewrite already changes this text (to y); left as it is' },
    ])
  })

  test('insertions at one offset all stay, before a replacement there', () => {
    const { edits, skipped } = mergeEdits([edit(4, 'old', 'new'), edit(4, '', 'import a\n'), edit(4, '', 'import b\n')])
    expect(edits.map(e => e.after)).toEqual(['import a\n', 'import b\n', 'new'])
    expect(skipped).toEqual([])
  })
})

// What lets call() take the permission pass's plan: every answer the disk
// gave it, asked again.
describe('observedDisk', () => {
  const signal = new AbortController().signal

  test('holds while nothing it was asked about changed, whatever else did', async () => {
    const a = write('a.ts', 'OLD\n')
    const observed = observedDisk()
    observed.view.read(a, undefined)
    observed.view.fileExists(join(dir, 'b.ts'))
    observed.view.list(dir)
    await observed.view.search(['OLD'], { root: dir, abortSignal: signal })
    mkdirSync(join(dir, 'unrelated'))
    expect(await observed.holds(signal)).toBe(true)
  })

  test('a file it read, rewritten', async () => {
    const a = write('a.ts', 'OLD\n')
    const observed = observedDisk()
    observed.view.read(a, undefined)
    writeFileSync(a, 'OLD, edited\n')
    expect(await observed.holds(signal)).toBe(false)
  })

  test('a file it found missing, created', async () => {
    const observed = observedDisk()
    observed.view.fileExists(join(dir, 'b.ts'))
    write('b.ts', '')
    expect(await observed.holds(signal)).toBe(false)
  })

  test('a directory it listed, with a new file', async () => {
    write('a.ts', '')
    const observed = observedDisk()
    observed.view.list(dir)
    write('b.ts', '')
    expect(await observed.holds(signal)).toBe(false)
  })

  test('a search that finds one more file', async () => {
    write('a.ts', 'OLD\n')
    const observed = observedDisk()
    await observed.view.search(['OLD'], { root: dir, abortSignal: signal })
    write('b.md', 'see OLD\n')
    expect(await observed.holds(signal)).toBe(false)
  })
})
