import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  applyEdits,
  approvalKey,
  commitStaged,
  fileChangeOf,
  KeptPlans,
  type PlannedFile,
  recordApproval,
  selectSites,
  stagePlan,
  touchedPaths,
  unapprovedFiles,
  writtenPath,
} from 'src/tools/RefactorTool/plan.js'

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

function makeContext(): ToolUseContext {
  return {
    abortController: new AbortController(),
    readFileState: new FileStateCache(100, 10_000_000),
    updateFileHistoryState: () => {},
    agentId: undefined,
  } as unknown as ToolUseContext
}

function write(rel: string, body: string): string {
  const abs = join(dir, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
  return abs
}

const noEncoding = (): undefined => undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refactor-plan-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// The splice every operation shares (rename's rewriteSource until 2026-12-12).
describe('applyEdits', () => {
  test('splices every edit without shifting the later ones', () => {
    const edits = [0, 6, 12].map(offset => ({ offset, before: 'cfg', after: 'configuration' }))
    expect(applyEdits('cfg + cfg + cfg', edits)).toBe('configuration + configuration + configuration')
  })

  test('a shorter replacement keeps the untouched text intact', () => {
    const edits = [3, 15].map(offset => ({ offset, before: 'longName', after: 'x' }))
    expect(applyEdits('aa(longName) + longName', edits)).toBe('aa(x) + x')
  })

  test('takes the edits in any order', () => {
    const edits = [
      { offset: 6, before: 'b', after: 'B' },
      { offset: 0, before: 'a', after: 'AA' },
    ]
    expect(applyEdits('a and b', edits)).toBe('AA and B')
  })

  // Discovery and the rewrite read the file separately. If it moved in
  // between, the offsets point at the wrong bytes — splicing them would
  // corrupt the file, so the batch has to abort instead.
  test('throws when an offset no longer holds what it replaces', () => {
    const edits = [0, 6].map(offset => ({ offset, before: 'cfg', after: 'x' }))
    expect(() => applyEdits('cfg + xxx', edits)).toThrow('no longer holds')
  })

  test('throws on two edits over the same text', () => {
    const edits = [
      { offset: 0, before: 'abc', after: 'x' },
      { offset: 1, before: 'bc', after: 'y' },
    ]
    expect(() => applyEdits('abc', edits)).toThrow('overlap')
  })

  test('no edits return the source untouched', () => {
    expect(applyEdits('cfg', [])).toBe('cfg')
  })

  // An added import line and the specifier rewrite that follows it can share
  // an offset: the insertion goes first, and several keep their given order.
  test('insertions at a replacement offset go before it, in the order given', () => {
    const edits = [
      { offset: 4, before: 'old', after: 'new' },
      { offset: 4, before: '', after: 'one ' },
      { offset: 4, before: '', after: 'two ' },
    ]
    expect(applyEdits('use old;', edits)).toBe('use one two new;')
  })
})

describe('approval record', () => {
  test('the files an approval covered pass, a new one is named', () => {
    const key = approvalKey(['move', 'a', 'b'], dir)
    recordApproval(key, ['/x', '/y'])
    expect(unapprovedFiles(key, ['/x'])).toEqual([])
    expect(unapprovedFiles(key, ['/x', '/z'])).toEqual(['/z'])
  })

  test('no approval on record is null, so the caller fails closed', () => {
    expect(unapprovedFiles(approvalKey(['never', 'approved'], dir), ['/x'])).toBeNull()
  })

  test('the key separates inputs and working directories', () => {
    expect(approvalKey(['a', 'b'], '/one')).not.toBe(approvalKey(['a', 'b'], '/two'))
    expect(approvalKey(['ab', ''], '/one')).not.toBe(approvalKey(['a', 'b'], '/one'))
  })
})

describe('a kept plan', () => {
  const holds = (answer: boolean) => async () => answer
  const signal = new AbortController().signal

  test('is taken once, under its key, while the tree holds', async () => {
    const kept = new KeptPlans<string>()
    kept.keep('k', 'plan', holds(true))
    expect(await kept.take('other', signal)).toBeNull()
    expect(await kept.take('k', signal)).toBe('plan')
    expect(await kept.take('k', signal)).toBeNull()
  })

  test('is dropped when the tree no longer answers as it did', async () => {
    const kept = new KeptPlans<string>()
    kept.keep('k', 'plan', holds(false))
    expect(await kept.take('k', signal)).toBeNull()
  })

  test('only the last few are kept', async () => {
    const kept = new KeptPlans<number>()
    for (let i = 0; i < 6; i++) kept.keep(`k${i}`, i, holds(true))
    expect(await kept.take('k0', signal)).toBeNull()
    expect(await kept.take('k5', signal)).toBe(5)
  })
})

describe('selectSites', () => {
  const sites = [{ id: 's01' }, { id: 's02' }]

  test('every site, or all but the excluded ones of the same plan', () => {
    expect(selectSites(sites, 't', {})).toEqual(sites)
    expect(selectSites(sites, 't', { exclude: ['s01'], sitesToken: 't' })).toEqual([{ id: 's02' }])
    expect(() => selectSites(sites, 't', { exclude: ['s01'], sitesToken: 'old' })).toThrow('sitesToken old is now t')
    expect(() => selectSites(sites, 't', { exclude: ['s09'], sitesToken: 't' })).toThrow('no such site id: s09')
  })
})

describe('a plan', () => {
  test('names every path it touches, a move by both ends', () => {
    const plan: PlannedFile[] = [
      { kind: 'update', absPath: '/a.ts', edits: [] },
      { kind: 'move', absPath: '/b.ts', movePath: '/c/b.ts', edits: [] },
      { kind: 'add', absPath: '/d.ts', content: '' },
    ]
    expect(touchedPaths(plan)).toEqual(['/a.ts', '/b.ts', '/c/b.ts', '/d.ts'])
    expect(plan.map(writtenPath)).toEqual(['/a.ts', '/c/b.ts', '/d.ts'])
  })

  test('stages and commits an update, a pure move, an edited move and an add in one batch', async () => {
    const importer = write('src/x.ts', "import { a } from './a/foo.js'\n")
    const moved = write('src/a/foo.ts', 'export const a = 1\n')
    const edited = write('src/a/bar.ts', "import { a } from './foo.js'\n")
    const plan: PlannedFile[] = [
      { kind: 'update', absPath: importer, edits: [{ offset: 19, before: './a/foo.js', after: './b/foo.js' }] },
      { kind: 'move', absPath: moved, movePath: join(dir, 'src/b/foo.ts'), edits: [] },
      {
        kind: 'move',
        absPath: edited,
        movePath: join(dir, 'src/c/bar.ts'),
        edits: [{ offset: 19, before: './foo.js', after: '../b/foo.js' }],
      },
      { kind: 'add', absPath: join(dir, 'src/b/index.ts'), content: "export * from './foo.js'\n" },
    ]

    const staged = stagePlan(plan, noEncoding)
    await commitStaged(staged, makeContext(), randomUUID())

    expect(readFileSync(importer, 'utf8')).toBe("import { a } from './b/foo.js'\n")
    expect(existsSync(moved)).toBe(false)
    expect(readFileSync(join(dir, 'src/b/foo.ts'), 'utf8')).toBe('export const a = 1\n')
    expect(existsSync(edited)).toBe(false)
    expect(readFileSync(join(dir, 'src/c/bar.ts'), 'utf8')).toBe("import { a } from '../b/foo.js'\n")
    expect(readFileSync(join(dir, 'src/b/index.ts'), 'utf8')).toBe("export * from './foo.js'\n")
    expect(staged.map(fileChangeOf).map(change => change.type)).toEqual(['update', 'move', 'move', 'add'])
    expect(fileChangeOf(staged[1]!)).toMatchObject({ absPath: moved, movePath: join(dir, 'src/b/foo.ts'), additions: 0 })
  })

  test('a file that cannot be staged refuses the whole batch with nothing written', () => {
    const importer = write('src/x.ts', "import { a } from './a/foo.js'\n")
    const plan: PlannedFile[] = [
      { kind: 'update', absPath: importer, edits: [{ offset: 19, before: './a/foo.js', after: './b/foo.js' }] },
      { kind: 'update', absPath: join(dir, 'src/gone.ts'), edits: [] },
    ]
    expect(() => stagePlan(plan, noEncoding)).toThrow('could not stage 1 of 2 file(s) — nothing was written')
    expect(readFileSync(importer, 'utf8')).toBe("import { a } from './a/foo.js'\n")
  })
})
