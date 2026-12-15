import { getPlatform } from 'src/shared/proc/platform.js'

type Arrow = '←' | '→' | '↑' | '↓'

/**
 * The key a hint names for a ctrl+arrow focus move. macOS keeps ctrl+arrows
 * for Spaces and Mission Control, so the terminal never sends them there;
 * each one has a ctrl+x chord beside it (defaultBindings.ts, and
 * readPaneChord for the explorer), and that is what a Mac hint names.
 * `caret` writes ctrl as ^, for the explorer's compact hint line.
 */
export function focusKeyHint(arrow: Arrow, caret = false): string {
  const ctrl = caret ? '^' : 'ctrl+'
  return getPlatform() === 'macos' ? `${ctrl}x ${arrow}` : `${ctrl}${arrow}`
}
