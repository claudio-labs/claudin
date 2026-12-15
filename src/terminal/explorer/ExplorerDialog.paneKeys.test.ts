// The explorer's pane keys on macOS. ExplorerDialog has no render harness (it
// drives the workspace scan and the highlighter), so its wiring is pinned on
// the source text, as DiffDialog's is. readPaneChord itself is tested in
// explorerActions.paneChord.test.ts.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, 'ExplorerDialog.tsx'), 'utf8')

describe('ExplorerDialog pane keys', () => {
  test('the tree and the editor read ctrl+x then ←/→ as ctrl+←/→; the overlays do not', () => {
    expect(source).toContain(
      '    if (!prompt && !confirmDelete && !fuzzy) {\n      k = readPaneChord(paneChordRef, input, k)\n      if (!k) return\n    }\n',
    )
  })

  test('the hint line names the keys through focusKeyHint', () => {
    expect(source).not.toContain('^←/esc tree')
    expect(source).not.toContain("' · ^→ editor'")
    expect(source).toContain("${focusKeyHint('←', true)}/esc tree`")
    expect(source).toContain("open ? ` · ${focusKeyHint('→', true)} editor` : ''")
  })
})
