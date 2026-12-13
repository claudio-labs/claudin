import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import type { RenameFileResult, RenameOutput } from 'src/tools/RefactorTool/rename/rename.js'
import { type RefactorOutput, renderToolResultMessage } from 'src/tools/RefactorTool/UI.js'
import type { FileChange } from 'src/tools/shared/stagedWrite/fileChange.js'

// The block a Refactor leaves in the transcript: a preview verbatim, or every
// written file as Patch shows it — Rename(new) (renamed from old), Update(path)
// with its diff — up to a row budget, then the caveats.

const NBSP_RE = /\u00a0/g
const WS_RE = /\s+/g

async function render(output: RefactorOutput, verbose = false, style?: 'condensed'): Promise<string> {
  const node = renderToolResultMessage(output, [], { verbose, ...(style && { style }) })
  return stripAnsi(await renderToString(<AppStateProvider>{node}</AppStateProvider>, 100)).replace(NBSP_RE, ' ')
}

const flat = (text: string): string => text.replace(WS_RE, ' ')

function file(absPath: string, sites: number, pairs: number): RenameFileResult {
  const lines: string[] = []
  for (let i = 0; i < pairs; i++) lines.push(`-old line ${i}`, `+new line ${i}`)
  return {
    relPath: absPath.replace('/repo/', ''),
    absPath,
    sites,
    additions: pairs,
    deletions: pairs,
    structuredPatch: [{ oldStart: 1, oldLines: pairs, newStart: 1, newLines: pairs, lines }],
  }
}

function applied(files: RenameFileResult[], extra: Partial<Extract<RenameOutput, { type: 'apply' }>> = {}): RenameOutput {
  return {
    type: 'apply',
    symbol: 'cfg',
    replacement: 'config',
    files,
    siteCount: files.reduce((n, f) => n + f.sites, 0),
    excluded: 0,
    skippedMasked: 0,
    unparsedFiles: [],
    unreadable: [],
    nonUtf8: [],
    ...extra,
  }
}

const moved: FileChange = {
  absPath: '/repo/src/a/foo.ts',
  movePath: '/repo/src/b/foo.ts',
  type: 'move',
  additions: 0,
  deletions: 0,
  structuredPatch: [],
}

const importer: FileChange = {
  absPath: '/repo/src/main.ts',
  type: 'update',
  additions: 1,
  deletions: 1,
  structuredPatch: [
    { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-import { foo } from './a/foo.js'", "+import { foo } from './b/foo.js'"] },
  ],
}

describe('Refactor rename result', () => {
  test('a preview renders its text verbatim', async () => {
    const out = await render({ type: 'preview', text: 'src/a.ts\n  s01 line 3', siteCount: 1, fileCount: 1 })
    expect(out).toContain('src/a.ts')
    expect(out).toContain('s01 line 3')
  })

  test('an apply that renamed nothing says so', async () => {
    expect(flat(await render(applied([])))).toContain('No site renamed.')
  })

  test('each file reads as an Edit result: Update(path), its counts, its diff', async () => {
    const out = flat(await render(applied([file('/repo/src/a.ts', 2, 1), file('/repo/src/b.ts', 1, 1)])))
    expect(out).toContain(`Update(${getDisplayPath('/repo/src/a.ts')})`)
    expect(out).toContain(`Update(${getDisplayPath('/repo/src/b.ts')})`)
    expect(out).toContain('Added 1 line, removed 1 line')
    expect(out).toContain('old line 0')
    expect(out).toContain('new line 0')
  })

  // The budget is checked before each file: the first always shows whole, and
  // every file that would cross it folds.
  test('past the inline budget the rest of the files fold into a tail line', async () => {
    const files = [file('/repo/src/a.ts', 20, 20), file('/repo/src/b.ts', 1, 1), file('/repo/src/c.ts', 1, 1)]
    const out = flat(await render(applied(files)))
    expect(out).toContain('… 2 more files (ctrl+o)')
    expect(out).not.toContain(getDisplayPath('/repo/src/b.ts'))
  })

  test('one folded file reads singular', async () => {
    const files = [file('/repo/src/a.ts', 20, 20), file('/repo/src/b.ts', 1, 1)]
    expect(flat(await render(applied(files)))).toContain('… 1 more file (ctrl+o)')
  })

  test('verbose lifts the budget', async () => {
    const files = [file('/repo/src/a.ts', 20, 20), file('/repo/src/b.ts', 1, 1), file('/repo/src/c.ts', 1, 1)]
    const out = flat(await render(applied(files), true))
    expect(out).toContain(getDisplayPath('/repo/src/c.ts'))
    expect(out).not.toContain('more file')
  })

  test('the caveats row names masked, excluded, unparsed, unreadable and non-UTF-8 files', async () => {
    const out = flat(
      await render(
        applied([file('/repo/src/a.ts', 1, 1)], {
          skippedMasked: 2,
          excluded: 1,
          unparsedFiles: ['x.foo'],
          nonUtf8: ['legacy.txt'],
          unreadable: ['gone.ts'],
        }),
      ),
    )
    expect(out).toContain('2 occurrences in strings/comments left untouched · 1 excluded')
    expect(out).toContain('no string/comment analysis for x.foo — strings and comments there were renamed too')
    expect(out).toContain('could not read gone.ts — left untouched')
    expect(out).toContain('not UTF-8, skipped: legacy.txt — Read with encoding to include')
  })

  test('one masked occurrence reads singular', async () => {
    const out = flat(await render(applied([file('/repo/src/a.ts', 1, 1)], { skippedMasked: 1 })))
    expect(out).toContain('1 occurrence in strings/comments left untouched')
  })

  // The row used to return early when an unreadable file was its only line
  // (pinned 2026-12-12, team memory `opencode-tools-mcp-round-2026-12`).
  test('an unreadable file alone opens the caveats row', async () => {
    const out = flat(await render(applied([file('/repo/src/a.ts', 1, 1)], { unreadable: ['gone.ts'] })))
    expect(out).toContain('could not read gone.ts — left untouched')
  })
})

describe('Refactor move result', () => {
  const move = (extra: Partial<Extract<RefactorOutput, { type: 'move' }>> = {}): RefactorOutput => ({
    type: 'move',
    text: 'Moved src/a/foo.ts → src/b/foo.ts.',
    files: [moved, importer],
    siteCount: 1,
    excluded: 0,
    repair: false,
    notRewritten: [],
    warnings: [],
    ...extra,
  })

  test('the moved file reads as Patch shows a move, the importer as an Update', async () => {
    const out = flat(await render(move()))
    expect(out).toContain(`Rename(${getDisplayPath('/repo/src/b/foo.ts')}) (renamed from ${getDisplayPath('/repo/src/a/foo.ts')})`)
    expect(out).toContain(`Update(${getDisplayPath('/repo/src/main.ts')})`)
    expect(out).toContain("+import { foo } from './b/foo.js'")
  })

  test('excluded sites, references not rewritten and warnings get a row each', async () => {
    const out = flat(
      await render(
        move({
          excluded: 2,
          notRewritten: [{ at: 'src/x.ts:4', reason: 'computed specifier', text: '`./a/${name}`' }],
          warnings: ['src/b/Foo.ts lands beside src/b/foo.ts'],
        }),
      ),
    )
    expect(out).toContain('2 excluded')
    expect(out).toContain('1 reference not rewritten — listed in the result')
    expect(out).toContain('src/b/Foo.ts lands beside src/b/foo.ts')
  })

  test("a sub-agent's condensed view keeps one row per change type", async () => {
    const out = flat(await render(move(), false, 'condensed'))
    expect(out).toContain('Update 1 file +1 −1')
    expect(out).toContain('Rename 1 file +0 −0')
  })

  test('a declaration move reads the same way', async () => {
    const out = flat(
      await render({
        type: 'declarations',
        text: 'Moved parse: src/a.ts → src/b.ts.',
        files: [{ ...importer, absPath: '/repo/src/a.ts' }, { ...importer, absPath: '/repo/src/b.ts', type: 'add' }],
        siteCount: 0,
        excluded: 0,
        notRewritten: [],
        warnings: [],
      }),
    )
    expect(out).toContain(`Update(${getDisplayPath('/repo/src/a.ts')})`)
    expect(out).toContain(`Write(${getDisplayPath('/repo/src/b.ts')})`)
  })

  test('a move or declaration preview renders its text verbatim', async () => {
    const moving = await render({
      type: 'movePreview',
      text: 'src/a/foo.ts → src/b/foo.ts\n  s01 src/main.ts:1',
      siteCount: 1,
      fileCount: 1,
      sitesToken: 'tok',
    })
    expect(moving).toContain('s01 src/main.ts:1')
    const declaring = await render({
      type: 'declarationsPreview',
      text: 'parse: src/a.ts → src/b.ts\n  s01 src/main.ts:2',
      siteCount: 1,
      sitesToken: 'tok',
    })
    expect(declaring).toContain('s01 src/main.ts:2')
  })
})
