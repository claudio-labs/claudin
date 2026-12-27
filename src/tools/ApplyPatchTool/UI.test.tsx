import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import type { ApplyPatchFileResult, ApplyPatchOutput } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { renderToolResultMessage } from 'src/tools/ApplyPatchTool/UI.js'

// The block a Patch leaves when "Collapse tools" leaves it out of the
// collapsed group (and what ctrl+o shows inside one): each file reads as an
// Edit result does — `Update(path)`, its counts, its diff.

// MessageResponse's gutter pads with a non-breaking space.
const NBSP_RE = /\u00a0/g
const WS_RE = /\s+/g

async function render(
  output: ApplyPatchOutput,
  options: { style?: 'condensed'; verbose?: boolean } = {},
  columns = 100,
): Promise<string> {
  const node = renderToolResultMessage(output, [], { verbose: false, ...options })
  // StructuredDiff reads the AppState settings (syntax highlighting).
  return stripAnsi(await renderToString(<AppStateProvider>{node}</AppStateProvider>, columns)).replace(
    NBSP_RE,
    ' ',
  )
}

const flat = (text: string): string => text.replace(WS_RE, ' ')

function file(
  absPath: string,
  type: ApplyPatchFileResult['type'],
  lines: string[],
  movePath?: string,
): ApplyPatchFileResult {
  return {
    absPath,
    type,
    ...(movePath && { movePath }),
    additions: lines.filter(line => line.startsWith('+')).length,
    deletions: lines.filter(line => line.startsWith('-')).length,
    structuredPatch: [
      {
        oldStart: 1,
        oldLines: lines.filter(line => !line.startsWith('+')).length,
        newStart: 1,
        newLines: lines.filter(line => !line.startsWith('-')).length,
        lines,
      },
    ],
  }
}

const UPDATED = file('/repo/src/a.ts', 'update', [' keep', '-old value', '+new value'])
const ADDED = file('/repo/src/new.ts', 'add', ['+first added', '+second added'])
const DELETED = file('/repo/src/gone.ts', 'delete', ['-gone one', '-gone two', '-gone three'])
const MOVED = file('/repo/src/old.ts', 'move', [' same', '-before', '+after'], '/repo/src/moved.ts')

describe('a Patch outside the collapsed group', () => {
  test('shows each file as an Update, with its counts and its diff', async () => {
    const text = await render({ files: [UPDATED] })
    expect(flat(text)).toContain(`Update(${getDisplayPath('/repo/src/a.ts')})`)
    expect(flat(text)).toContain('Added 1 line, removed 1 line')
    expect(text).toContain('old value')
    expect(text).toContain('new value')
  })

  test('keeps the files in patch order, each with its own diff', async () => {
    const text = await render({ files: [ADDED, UPDATED] })
    const write = text.indexOf(`Write(${getDisplayPath('/repo/src/new.ts')})`)
    const update = text.indexOf(`Update(${getDisplayPath('/repo/src/a.ts')})`)
    expect(write).toBeGreaterThanOrEqual(0)
    expect(update).toBeGreaterThan(write)
    expect(text.indexOf('second added')).toBeGreaterThan(write)
    expect(text.indexOf('second added')).toBeLessThan(update)
    expect(flat(text)).toContain('Added 2 lines')
  })

  test('a deleted file stops at its count, without the removed lines', async () => {
    const text = await render({ files: [DELETED] })
    expect(flat(text)).toContain(`Delete(${getDisplayPath('/repo/src/gone.ts')})`)
    expect(flat(text)).toContain('Removed 3 lines')
    expect(text).not.toContain('gone two')
  })

  test('a moved file names where it came from', async () => {
    const text = await render({ files: [MOVED] })
    expect(flat(text)).toContain(
      `Rename(${getDisplayPath('/repo/src/moved.ts')}) (renamed from ${getDisplayPath('/repo/src/old.ts')})`,
    )
    expect(text).toContain('after')
  })

  test('drops the /diff hint the summary needed', async () => {
    const text = await render({ files: [UPDATED] })
    expect(text).not.toContain('run /diff')
  })

  test('still reports the changes left out', async () => {
    const text = await render({ files: [UPDATED], notApplied: ['a hunk did not match'] })
    expect(text).toContain('1 change not applied')
  })

  test('the header stays one line on a narrow terminal', async () => {
    const text = await render({ files: [UPDATED] }, {}, 40)
    expect(flat(text)).toContain(`Update(${getDisplayPath('/repo/src/a.ts')})`)
  })

  // The patch keeps the file's own tabs, and a row measured without them ran
  // past the edge of the terminal: the text there was cut, not wrapped.
  test('a long tab-indented line wraps without losing text', async () => {
    const code = 'call("one", "two", "three", "four", "five", "six")'
    const text = await render({ files: [file('/repo/main.go', 'add', [`+\t\t\t${code}`])] }, {}, 60)
    const drawn = text.split('\n').slice(2).map(row => row.slice(row.indexOf('+') + 1).trimEnd())
    expect(drawn.length).toBeGreaterThan(1)
    expect(drawn.join('')).toBe(`      ${code}`)
  })
})

describe('a Patch in a sub-agent progress view (condensed)', () => {
  test('keeps the one-row-per-type summary, without the diff', async () => {
    const text = await render({ files: [UPDATED, ADDED] }, { style: 'condensed' })
    expect(flat(text)).toContain('Write 1 file')
    expect(flat(text)).toContain('Update 1 file')
    expect(text).toContain('run /diff to review full changes')
    expect(text).not.toContain('new value')
  })

  test('verbose opens every file under its row', async () => {
    const text = await render({ files: [UPDATED] }, { style: 'condensed', verbose: true })
    expect(flat(text)).toContain(`Update(${getDisplayPath('/repo/src/a.ts')})`)
    expect(text).not.toContain('new value')
  })
})
