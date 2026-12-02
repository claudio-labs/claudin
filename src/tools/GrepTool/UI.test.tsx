import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { renderToolResultMessage } from 'src/tools/GrepTool/UI.js'

// The row the user sees under a Grep call. `files_without_match` lists the
// files LACKING the pattern, so a bare "Found 2 files" there reads as the
// opposite answer; the model is told "without a match", and so is the user.

// MessageResponse's `⎿` gutter pads with a non-breaking space.
const NBSP_RE = /\u00a0/g

async function row(output: Parameters<typeof renderToolResultMessage>[0], verbose = false): Promise<string> {
  const out = await renderToString(renderToolResultMessage(output, [], { verbose }), 100)
  return stripAnsi(out).replace(NBSP_RE, ' ').trim()
}

describe('the grep result row', () => {
  test('files_without_match says the files lack a match', async () => {
    const text = await row({ mode: 'files_without_match', numFiles: 2, filenames: ['a.md', 'b.md'] })
    expect(text).toContain('Found 2 files without a match')
  })

  test('one file without a match is singular', async () => {
    const text = await row({ mode: 'files_without_match', numFiles: 1, filenames: ['a.md'] }, true)
    expect(text).toContain('Found 1 file without a match')
  })

  test('files_with_matches keeps its plain label (control)', async () => {
    const text = await row({ mode: 'files_with_matches', numFiles: 2, filenames: ['a.md', 'b.md'] })
    expect(text).toContain('Found 2 files')
    expect(text).not.toContain('without')
  })
})
