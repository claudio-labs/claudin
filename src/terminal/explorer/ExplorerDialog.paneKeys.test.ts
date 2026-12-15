// The explorer's pane keys on macOS. ExplorerDialog has no render harness (it
// drives the workspace scan and the highlighter), so its wiring is pinned on
// the source text, as DiffDialog's is. The bindings themselves are tested in
// keybindings/defaultBindings.test.ts.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, 'ExplorerDialog.tsx'), 'utf8')

describe('ExplorerDialog pane keys', () => {
  // A raw ctrl+x never reaches the dialog: useCancelRequest keeps Chat
  // handlers registered under every dialog, so the chord interceptor takes
  // ctrl+x as the start of a Chat chord. The pane keys are therefore
  // Explorer actions in the registry, where the chord can resolve to them.
  test('the pane keys are Explorer actions, off while an overlay has the keys', () => {
    expect(source).toContain("      'explorer:focusEditor': () => {\n")
    expect(source).toContain("      'explorer:focusTree': () => {\n")
    expect(source).toContain("    { context: 'Explorer', isActive: !prompt && !confirmDelete && !fuzzy },\n")
    expect(source).not.toContain('key.ctrl && key.rightArrow')
    expect(source).not.toContain('key.ctrl && key.leftArrow')
    expect(source).not.toContain('readPaneChord')
  })

  test('the hint line names the keys through focusKeyHint', () => {
    expect(source).not.toContain('^←/esc tree')
    expect(source).not.toContain("' · ^→ editor'")
    expect(source).toContain("${focusKeyHint('←', true)}/esc tree`")
    expect(source).toContain("open ? ` · ${focusKeyHint('→', true)} editor` : ''")
  })
})
