// ctrl+x then ←/→ is the explorer's spelling of ctrl+←/→ for macOS, which
// keeps ctrl+arrows for switching Spaces before the terminal sees them.
import { describe, expect, test } from 'bun:test'
import { readPaneChord } from 'src/terminal/explorer/explorerActions.js'

type Key = { ctrl: boolean; leftArrow: boolean; rightArrow: boolean; escape: boolean }

function key(over: Partial<Key> = {}): Key {
  return { ctrl: false, leftArrow: false, rightArrow: false, escape: false, ...over }
}

describe('readPaneChord', () => {
  test('ctrl+x then → or ← comes out as ctrl+→ / ctrl+←', () => {
    const pending = { current: false }
    expect(readPaneChord(pending, 'x', key({ ctrl: true }))).toBeNull()
    expect(readPaneChord(pending, '', key({ rightArrow: true }))).toEqual(key({ ctrl: true, rightArrow: true }))
    expect(pending.current).toBe(false)

    expect(readPaneChord(pending, 'x', key({ ctrl: true }))).toBeNull()
    expect(readPaneChord(pending, '', key({ leftArrow: true }))).toEqual(key({ ctrl: true, leftArrow: true }))
    expect(pending.current).toBe(false)
  })

  test('any other key after ctrl+x cancels the chord and is used up', () => {
    const pending = { current: false }
    readPaneChord(pending, 'x', key({ ctrl: true }))
    expect(readPaneChord(pending, 'j', key())).toBeNull()
    expect(pending.current).toBe(false)
    expect(readPaneChord(pending, 'j', key())).toEqual(key())

    readPaneChord(pending, 'x', key({ ctrl: true }))
    expect(readPaneChord(pending, '', key({ escape: true }))).toBeNull()
    expect(readPaneChord(pending, '', key({ rightArrow: true }))).toEqual(key({ rightArrow: true }))
  })

  test('keys outside the chord pass through as they are', () => {
    const pending = { current: false }
    expect(readPaneChord(pending, 'x', key())).toEqual(key())
    expect(readPaneChord(pending, '', key({ ctrl: true, rightArrow: true }))).toEqual(key({ ctrl: true, rightArrow: true }))
    expect(readPaneChord(pending, 'd', key({ ctrl: true }))).toEqual(key({ ctrl: true }))
    expect(pending.current).toBe(false)
  })
})
