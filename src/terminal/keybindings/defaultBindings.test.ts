// The pane-focus keys are ctrl+arrows, and macOS keeps those for Spaces and
// Mission Control (System Settings › Keyboard › Keyboard Shortcuts › Mission
// Control), so on a Mac the terminal never sends them. Each one has a ctrl+x
// chord beside it that every terminal delivers. The keys go through the real
// Ink parser as the bytes a terminal writes, and the resolver the chord
// interceptor uses.
import { describe, expect, test } from 'bun:test'
import { InputEvent } from 'src/terminal/ink/events/input-event.js'
import { INITIAL_STATE, type ParsedKey, parseMultipleKeypresses } from 'src/terminal/ink/parse-keypress.js'
import { DEFAULT_BINDINGS } from 'src/terminal/keybindings/defaultBindings.js'
import { parseBindings } from 'src/terminal/keybindings/parser.js'
import { resolveKeyWithChordState } from 'src/terminal/keybindings/resolver.js'
import type { KeybindingContextName, ParsedKeystroke } from 'src/terminal/keybindings/types.js'

const bindings = parseBindings(DEFAULT_BINDINGS)

const CTRL_X = '\x18'
const ARROW = { up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D' } as const
const CTRL_ARROW = { up: '\x1b[1;5A', down: '\x1b[1;5B', right: '\x1b[1;5C', left: '\x1b[1;5D' } as const

function press(bytes: string, contexts: KeybindingContextName[], pending: ParsedKeystroke[] | null = null) {
  const [items] = parseMultipleKeypresses(INITIAL_STATE, bytes)
  const event = new InputEvent(items[0] as ParsedKey)
  return resolveKeyWithChordState(event.input, event.key, contexts, bindings, pending)
}

function chord(contexts: KeybindingContextName[], second: string) {
  const first = press(CTRL_X, contexts)
  if (first.type !== 'chord_started') return first
  return press(second, contexts, first.pending)
}

const FOCUS_KEYS = [
  ['Chat', 'right', 'chat:focusPanel'],
  ['DiffDialog', 'left', 'diff:focusPrompt'],
  ['DiffDialog', 'up', 'diff:focusSectionUp'],
  ['DiffDialog', 'down', 'diff:focusSectionDown'],
  ['Explorer', 'right', 'explorer:focusEditor'],
  ['Explorer', 'left', 'explorer:focusTree'],
] as const

describe('pane-focus keys', () => {
  test.each(FOCUS_KEYS)('%s: ctrl+x then %s runs %s', (context, arrow, action) => {
    expect(chord([context, 'Global'], ARROW[arrow])).toEqual({ type: 'match', action })
  })

  test.each(FOCUS_KEYS)('%s: ctrl+%s still runs %s', (context, arrow, action) => {
    expect(press(CTRL_ARROW[arrow], [context, 'Global'])).toEqual({ type: 'match', action })
  })

  // useCancelRequest keeps Chat handlers registered under every dialog, so
  // the chord interceptor reads the Chat chords in /explorer too and ctrl+x
  // always starts a chord there: a raw ctrl+x never reaches the dialog, and
  // the explorer's own chord has to win the second key.
  test('in /explorer, with the Chat chords live, ctrl+x then ← / → reach the explorer', () => {
    const contexts: KeybindingContextName[] = ['Chat', 'Explorer', 'Global']
    expect(chord(contexts, ARROW.right)).toEqual({ type: 'match', action: 'explorer:focusEditor' })
    expect(chord(contexts, ARROW.left)).toEqual({ type: 'match', action: 'explorer:focusTree' })
  })
})
