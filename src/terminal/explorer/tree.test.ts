import { describe, expect, test } from 'bun:test'
import type { DiffFile } from 'src/vcs/diff/hooks/useDiffData.js'
import type { RepoGroup } from 'src/vcs/diff/ui/types.js'
import {
  buildChangedRows,
  buildExplorerGroup,
  buildExplorerRows,
  CHANGED_GROUP_KEY,
  collapseKeyOf,
  collectChangedFiles,
  initialCollapsed,
  tintByPath,
} from 'src/terminal/explorer/tree.js'

const ROOT = '/repo'
const PATHS = ['a.ts', 'src/b.ts', 'src/c.ts']

describe('buildExplorerGroup', () => {
  test('wraps a flat path list as one synthetic group', () => {
    const g = buildExplorerGroup(ROOT, PATHS)
    expect(g.root).toBe(ROOT)
    expect(g.files.map(f => f.path)).toEqual(PATHS)
    // Synthetic files carry no churn / status flags → clean tree rows.
    expect(g.files[0]).toMatchObject({ isBinary: false, linesAdded: 0 })
  })
})

describe('buildExplorerRows', () => {
  test('expanded: folder first (with children), then top-level files', () => {
    const g = buildExplorerGroup(ROOT, PATHS)
    const rows = buildExplorerRows(g, new Set())
    expect(rows.map(r => r.kind)).toEqual(['dir', 'file', 'file', 'file'])
    expect(rows[0]).toMatchObject({ kind: 'dir', label: 'src', collapsed: false })
    const fileRows = rows.filter(r => r.kind === 'file')
    expect(fileRows.map(r => (r.kind === 'file' ? r.file.path : ''))).toEqual([
      'src/b.ts',
      'src/c.ts',
      'a.ts',
    ])
  })

  test('collapsed top-level dir hides its subtree', () => {
    const g = buildExplorerGroup(ROOT, PATHS)
    const collapsed = initialCollapsed(g)
    const rows = buildExplorerRows(g, collapsed)
    expect(rows.map(r => r.kind)).toEqual(['dir', 'file'])
    expect(rows[0]).toMatchObject({ kind: 'dir', collapsed: true })
    expect(rows[1]).toMatchObject({ kind: 'file' })
    expect(rows[1].kind === 'file' && rows[1].file.path).toBe('a.ts')
  })
})

describe('initialCollapsed', () => {
  test('collapses every top-level directory (compacted chains included)', () => {
    const g = buildExplorerGroup(ROOT, ['deep/very/nested.ts', 'top.ts'])
    const collapsed = initialCollapsed(g)
    // The single-child chain compacts to "deep/very" → that is the real key.
    expect(collapsed.has(`${ROOT}\u0000deep/very`)).toBe(true)
    const rows = buildExplorerRows(g, collapsed)
    expect(rows.map(r => r.kind)).toEqual(['dir', 'file'])
  })
})

describe('collapseKeyOf', () => {
  test('returns the key for dir rows and null for file rows', () => {
    const g = buildExplorerGroup(ROOT, PATHS)
    const rows = buildExplorerRows(g, new Set())
    expect(collapseKeyOf(rows[0]!)).toBe(`${ROOT}\u0000src`)
    const file = rows.find(r => r.kind === 'file')!
    expect(collapseKeyOf(file)).toBeNull()
  })
})

function changedFile(path: string): DiffFile {
  return {
    path,
    linesAdded: 1,
    linesRemoved: 0,
    isBinary: false,
    isLargeFile: false,
    isTruncated: false,
  }
}

function repoGroup(root: string, paths: string[]): RepoGroup {
  return {
    root,
    name: root.split('/').pop() ?? root,
    branch: 'main',
    files: paths.map(changedFile),
    hunks: new Map(),
  }
}

describe('collectChangedFiles', () => {
  test('names each file from the explorer root, whatever repo it is in', () => {
    const entries = collectChangedFiles(ROOT, [
      repoGroup(ROOT, ['a.ts']),
      repoGroup(`${ROOT}/inner`, ['site/api/index.html']),
    ])
    expect(entries).toEqual([
      { file: changedFile('a.ts'), root: ROOT, label: 'a.ts' },
      {
        file: changedFile('inner/site/api/index.html'),
        root: ROOT,
        label: 'inner/site/api/index.html',
      },
    ])
  })

  test('a file outside the explorer root has a path that leads to it, and the label of its repo', () => {
    const entries = collectChangedFiles(ROOT, [
      repoGroup('/elsewhere/other', ['src/x.ts']),
    ])
    expect(entries).toEqual([
      { file: changedFile('../elsewhere/other/src/x.ts'), root: ROOT, label: 'other/src/x.ts' },
    ])
  })

  test('a file the explorer root took the place of has a label too', () => {
    const [entry] = collectChangedFiles(`${ROOT}/docs`, [repoGroup(ROOT, ['docs'])])
    expect(entry!.label).toBe('repo/docs')
  })
})

describe('tintByPath', () => {
  test('goes by path: the label of a file outside could name one inside', () => {
    const entries = collectChangedFiles(`${ROOT}/pkg`, [repoGroup(ROOT, ['a.ts', 'pkg/b.ts'])])
    expect(entries.map(e => e.label)).toEqual(['repo/a.ts', 'b.ts'])
    expect([...tintByPath(entries).keys()]).toEqual(['../a.ts', 'b.ts'])
  })

  test('says what became of each file', () => {
    const kinds: Partial<DiffFile>[] = [{}, { isUntracked: true }, { isNewFile: true }, { renamedFrom: 'old.ts' }]
    const entries = kinds.map((kind, i) => ({ file: { ...changedFile(`${i}.ts`), ...kind }, root: ROOT, label: '' }))
    expect([...tintByPath(entries).values()]).toEqual(['warning', 'success', 'success', 'suggestion'])
  })
})

describe('buildChangedRows', () => {
  const entries = collectChangedFiles(ROOT, [
    repoGroup(`${ROOT}/inner`, ['site/b/index.html', 'site/a/index.html']),
  ])

  test('collapsed by default state: header only', () => {
    const rows = buildChangedRows(entries, new Set([CHANGED_GROUP_KEY]))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'group', name: 'Changed', meta: '2 files' })
  })

  test('expanded: one path-labelled row per file, sorted by label', () => {
    const rows = buildChangedRows(entries, new Set())
    const files = rows.filter(r => r.kind === 'file')
    // Same-basename files stay distinguishable — the label, not the basename,
    // is what the row renders.
    expect(files.map(r => (r.kind === 'file' ? r.label : ''))).toEqual([
      'inner/site/a/index.html',
      'inner/site/b/index.html',
    ])
    expect(files[0]).toMatchObject({ root: ROOT, file: { path: 'inner/site/a/index.html' }, depth: 0 })
  })

  test('no rows at all when nothing changed', () => {
    expect(buildChangedRows([], new Set())).toEqual([])
  })
})
