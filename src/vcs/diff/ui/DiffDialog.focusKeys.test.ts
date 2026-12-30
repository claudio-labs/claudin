// The pane-focus hints in /diff, pinned on the source text (as in
// DiffDialog.revertWiring.test.ts), since a mounted dialog shows only the hints
// that fit: every hint for a ctrl+arrow focus move names its key through
// focusKeyHint, which says `ctrl+x <arrow>` on macOS, where ctrl+arrows never
// reach the terminal. The chords themselves are in defaultBindings.test.ts.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, 'DiffDialog.tsx'), 'utf8')

describe('DiffDialog focus-key hints', () => {
  test('no hint spells a ctrl+arrow key itself', () => {
    expect(source).not.toMatch(/'ctrl\+[←→↑↓] /)
    expect(source).not.toContain('ctrl+↓ to move into it')
  })

  test('each one names its key through focusKeyHint', () => {
    expect(source).toContain("import { focusKeyHint } from 'src/terminal/keybindings/focusKeyHint.js'")
    expect(source).toContain("? [`${focusKeyHint('→')} panel`, 'type to chat']")
    expect(source).toContain("                `${focusKeyHint('↑')} files`,")
    expect(source).toContain("                `${focusKeyHint('↓')} diff`,")
    expect(source.split("...(sidePanel ? [`${focusKeyHint('←')} chat`] : []),")).toHaveLength(3)
    expect(source).toContain(
      "setRevertNotice(`x reverts a hunk in the diff: ${focusKeyHint('↓')} to move into it`)",
    )
  })
})
