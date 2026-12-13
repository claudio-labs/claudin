import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import type { RenameFileResult, RenameOutput } from 'src/tools/RefactorTool/rename/rename.js'
import { renderToolResultMessage } from 'src/tools/RefactorTool/UI.js'

// The block a Rename leaves in the transcript: a preview verbatim, or the
// count line, one diff per file up to a line budget, and the caveats row.

const NBSP_RE = /\u00a0/g
const WS_RE = /\s+/g

async function render(output: RenameOutput, verbose = false): Promise<string> {
  const node = renderToolResultMessage(output, [], { verbose })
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

describe('Rename result', () => {
  test('a preview renders its text verbatim', async () => {
    const out = await render({ type: 'preview', text: 'src/a.ts\n  s01 line 3', siteCount: 1, fileCount: 1 })
    expect(out).toContain('src/a.ts')
    expect(out).toContain('s01 line 3')
  })

  test('an apply that renamed nothing says so', async () => {
    expect(flat(await render(applied([])))).toContain('No site renamed.')
  })

  test('counts sites and files, then shows each file with its counts and diff', async () => {
    const out = flat(await render(applied([file('/repo/src/a.ts', 2, 1), file('/repo/src/b.ts', 1, 1)])))
    expect(out).toContain('Renamed 3 sites in 2 files')
    expect(out).toContain(getDisplayPath('/repo/src/a.ts'))
    expect(out).toContain(getDisplayPath('/repo/src/b.ts'))
    expect(out).toContain('+1 −1')
    expect(out).toContain('old line 0')
    expect(out).toContain('new line 0')
  })

  test('one site in one file reads singular', async () => {
    expect(flat(await render(applied([file('/repo/src/a.ts', 1, 1)])))).toContain('Renamed 1 site in 1 file')
  })

  // The budget is checked before each file: the one that crosses it still
  // shows whole, and every file after it folds.
  test('past the inline budget the rest of the files fold into a tail line', async () => {
    const files = [file('/repo/src/a.ts', 20, 20), file('/repo/src/b.ts', 1, 1), file('/repo/src/c.ts', 1, 1)]
    const out = flat(await render(applied(files)))
    expect(out).toContain('… and 2 more files — run /diff to review full changes')
    expect(out).not.toContain(getDisplayPath('/repo/src/b.ts'))
  })

  test('one folded file reads singular', async () => {
    const files = [file('/repo/src/a.ts', 20, 20), file('/repo/src/b.ts', 1, 1)]
    expect(flat(await render(applied(files)))).toContain('… and 1 more file — run /diff')
  })

  test('verbose lifts the budget', async () => {
    const files = [file('/repo/src/a.ts', 20, 20), file('/repo/src/b.ts', 1, 1), file('/repo/src/c.ts', 1, 1)]
    const out = flat(await render(applied(files), true))
    expect(out).toContain(getDisplayPath('/repo/src/c.ts'))
    expect(out).not.toContain('more file')
  })

  test('the caveats row names masked, excluded, unparsed and non-UTF-8 files', async () => {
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

  // Pre-existing gap (team memory `opencode-tools-mcp-round-2026-12`): the row
  // returns early when nothing but an unreadable file would fill it.
  test('an unreadable file alone does not open the caveats row', async () => {
    const out = flat(await render(applied([file('/repo/src/a.ts', 1, 1)], { unreadable: ['gone.ts'] })))
    expect(out).not.toContain('could not read')
  })
})
