import { describe, expect, test } from 'bun:test'
import { Buffer } from 'buffer'
import {
  INITIAL_STATE,
  type ParsedInput,
  type ParsedKey,
  parseMultipleKeypresses,
} from 'src/terminal/ink/parse-keypress.js'

// Everything goes through parseMultipleKeypresses, the entry App.tsx feeds
// stdin to, so a sequence is pinned as the tokenizer actually delivers it.

/** Every item one read produces, after flushing what the tokenizer held back. */
function parseAll(input: Buffer | string): ParsedInput[] {
  const [items, state] = parseMultipleKeypresses(INITIAL_STATE, input)
  const [flushed] = parseMultipleKeypresses(state, null)
  return [...items, ...flushed]
}

/** The single item a read produces. */
function only(input: Buffer | string): ParsedInput {
  const items = parseAll(input)
  expect(items).toHaveLength(1)
  return items[0]!
}

type KeyShape = Pick<ParsedKey, 'name' | 'ctrl' | 'meta' | 'shift' | 'option' | 'super'>

/** The name and modifiers of the single key a read produces. */
function keyOf(input: Buffer | string): KeyShape {
  const item = only(input)
  expect(item.kind).toBe('key')
  const { name, ctrl, meta, shift, option, super: sup } = item as ParsedKey
  return { name, ctrl, meta, shift, option, super: sup }
}

const NONE = { ctrl: false, meta: false, shift: false, option: false, super: false }
const key = (name: string | undefined, mods: Partial<typeof NONE> = {}): KeyShape => ({
  name,
  ...NONE,
  ...mods,
})

describe('terminal responses come out as responses, not keys', () => {
  test('DECRPM', () => {
    expect(only('\x1b[?2026;1$y')).toEqual({
      kind: 'response',
      sequence: '\x1b[?2026;1$y',
      response: { type: 'decrpm', mode: 2026, status: 1 },
    })
  })

  test('DA1, with and without parameters', () => {
    expect(only('\x1b[?62;22c')).toMatchObject({
      kind: 'response',
      response: { type: 'da1', params: [62, 22] },
    })
    expect(only('\x1b[?c')).toMatchObject({
      kind: 'response',
      response: { type: 'da1', params: [] },
    })
  })

  test('DA2', () => {
    expect(only('\x1b[>1;4000;0c')).toMatchObject({
      kind: 'response',
      response: { type: 'da2', params: [1, 4000, 0] },
    })
  })

  test('kitty keyboard flags (CSI ? flags u)', () => {
    expect(only('\x1b[?7u')).toMatchObject({
      kind: 'response',
      response: { type: 'kittyKeyboard', flags: 7 },
    })
  })

  test('DECXCPR cursor position (CSI ? row ; col R)', () => {
    expect(only('\x1b[?12;40R')).toMatchObject({
      kind: 'response',
      response: { type: 'cursorPosition', row: 12, col: 40 },
    })
  })

  test('an OSC reply ended by BEL or by ST', () => {
    expect(only('\x1b]11;rgb:0000/1111/2222\x07')).toMatchObject({
      kind: 'response',
      response: { type: 'osc', code: 11, data: 'rgb:0000/1111/2222' },
    })
    expect(only('\x1b]10;rgb:ffff/ffff/ffff\x1b\\')).toMatchObject({
      kind: 'response',
      response: { type: 'osc', code: 10, data: 'rgb:ffff/ffff/ffff' },
    })
  })

  test('XTVERSION, ended by ST or by BEL', () => {
    expect(only('\x1bP>|ghostty 1.4.0\x1b\\')).toEqual({
      kind: 'response',
      sequence: '\x1bP>|ghostty 1.4.0\x1b\\',
      response: { type: 'xtversion', name: 'ghostty 1.4.0' },
    })
    expect(only('\x1bP>|xterm.js(5.5.0)\x07')).toMatchObject({
      kind: 'response',
      response: { type: 'xtversion', name: 'xterm.js(5.5.0)' },
    })
  })

  // The replies Ghostty 1.4.0 sent to the startup probe, verbatim (2026-12-17).
  test('Kitty graphics replies, with their keys and message', () => {
    expect(only('\x1b_Gi=31;OK\x1b\\')).toEqual({
      kind: 'response',
      sequence: '\x1b_Gi=31;OK\x1b\\',
      response: { type: 'kittyGraphics', id: 31, keys: { i: '31' }, message: 'OK' },
    })
    expect(only('\x1b_Gi=32;EINVAL: dimensions required\x1b\\')).toMatchObject({
      kind: 'response',
      response: { type: 'kittyGraphics', id: 32, message: 'EINVAL: dimensions required' },
    })
    // kitty 0.50+ echoes the features it implements.
    expect(only('\x1b_Gi=32,e=T,U=1;OK\x1b\\')).toMatchObject({
      kind: 'response',
      response: { type: 'kittyGraphics', id: 32, keys: { i: '32', e: 'T', U: '1' }, message: 'OK' },
    })
  })

  test('a Kitty graphics reply ended by BEL, or without an id', () => {
    expect(only('\x1b_Gi=31;OK\x07')).toMatchObject({
      kind: 'response',
      response: { type: 'kittyGraphics', id: 31 },
    })
    expect(only('\x1b_G;OK\x1b\\')).toMatchObject({
      kind: 'response',
      response: { type: 'kittyGraphics', id: 0, keys: {}, message: 'OK' },
    })
  })

  test('cell and text-area sizes in pixels (CSI 6/4 ; h ; w t)', () => {
    expect(only('\x1b[6;21;10t')).toEqual({
      kind: 'response',
      sequence: '\x1b[6;21;10t',
      response: { type: 'cellPixelSize', height: 21, width: 10 },
    })
    expect(only('\x1b[4;987;1860t')).toMatchObject({
      kind: 'response',
      response: { type: 'windowPixelSize', height: 987, width: 1860 },
    })
  })

  test('the whole Ghostty probe answer, read at once, is five responses and no key', () => {
    const items = parseAll(
      '\x1bP>|ghostty 1.4.0+omarchy.2\x1b\\\x1b_Gi=31;OK\x1b\\\x1b_Gi=32;EINVAL: dimensions required\x1b\\\x1b[6;21;10t\x1b[4;987;1860t\x1b[?62;22;52c',
    )
    expect(items.map(i => (i.kind === 'response' ? i.response.type : i.kind))).toEqual([
      'xtversion',
      'kittyGraphics',
      'kittyGraphics',
      'cellPixelSize',
      'windowPixelSize',
      'da1',
    ])
  })

  test('an APC that is not a graphics reply stays a nameless key', () => {
    expect(keyOf('\x1b_Xfoo\x1b\\')).toEqual(key(''))
  })

  test('a response read together with typing splits from the keys around it', () => {
    const items = parseAll('a\x1b[?1u')
    expect(items.map(i => i.kind)).toEqual(['key', 'response'])
  })

  test('an unknown CSI, OSC or DCS reply falls through to a nameless key', () => {
    for (const seq of ['\x1b[?1;2x', '\x1b]abc\x07', '\x1bP1$r0m\x1b\\']) {
      expect([seq, keyOf(seq)]).toEqual([seq, key('')])
    }
  })
})

describe('mouse', () => {
  test('SGR press, release and drag are mouse events with 1-based cells', () => {
    expect(only('\x1b[<0;10;5M')).toEqual({
      kind: 'mouse',
      button: 0,
      action: 'press',
      col: 10,
      row: 5,
      sequence: '\x1b[<0;10;5M',
    })
    expect(only('\x1b[<0;10;5m')).toMatchObject({ kind: 'mouse', action: 'release' })
    expect(only('\x1b[<32;11;6M')).toMatchObject({ kind: 'mouse', button: 32 })
  })

  test('SGR wheel stays a key, modifier bits ignored', () => {
    expect(keyOf('\x1b[<64;3;4M')).toEqual(key('wheelup'))
    expect(keyOf('\x1b[<65;3;4M')).toEqual(key('wheeldown'))
    expect(keyOf('\x1b[<80;3;4M')).toEqual(key('wheelup'))
  })

  test('X10 wheel is a key and an X10 click is swallowed as "mouse"', () => {
    expect(keyOf('\x1b[M`!!')).toEqual(key('wheelup'))
    expect(keyOf('\x1b[Ma!!')).toEqual(key('wheeldown'))
    expect(keyOf('\x1b[M !!')).toEqual(key('mouse'))
  })

  test('an orphaned mouse tail whose ESC was flushed early is re-synthesized', () => {
    expect(keyOf('[<64;10;5M')).toEqual(key('wheelup'))
    expect(only('[<0;10;5M')).toMatchObject({
      kind: 'mouse',
      button: 0,
      sequence: '\x1b[<0;10;5M',
    })
    expect(keyOf('[M`!!')).toEqual(key('wheelup'))
  })
})

describe('bracketed paste', () => {
  test('a sequence inside a paste is literal text', () => {
    const item = only('\x1b[200~a\x1b[Ab\x1b[201~') as ParsedKey
    expect(item).toMatchObject({ kind: 'key', isPasted: true, sequence: 'a\x1b[Ab' })
  })

  test('an empty paste still emits a paste key', () => {
    expect(only('\x1b[200~\x1b[201~')).toMatchObject({ isPasted: true, sequence: '' })
  })

  test('a paste left open is emitted on flush', () => {
    const [items, state] = parseMultipleKeypresses(INITIAL_STATE, '\x1b[200~abc')
    expect(items).toEqual([])
    expect(state.mode).toBe('IN_PASTE')
    const [flushed, after] = parseMultipleKeypresses(state, null)
    expect(flushed).toEqual([expect.objectContaining({ isPasted: true, sequence: 'abc' })])
    expect(after.mode).toBe('NORMAL')
  })
})

describe('raw input', () => {
  test('a single high byte from a Buffer is Alt plus the low character', () => {
    const item = only(Buffer.from([0xe1])) as ParsedKey
    expect(item.sequence).toBe('\x1ba')
    expect(item.meta).toBe(true)
  })

  test('a multi-byte Buffer is read as text', () => {
    expect(parseAll(Buffer.from('hi')).map(i => (i as ParsedKey).name)).toEqual(['h', 'i'])
  })

  test('a non-string input is stringified and an empty one yields nothing', () => {
    expect(keyOf(7 as unknown as string)).toEqual(key('number'))
    expect(parseAll('')).toEqual([])
  })
})

describe('single-byte and Alt keys', () => {
  test.each([
    ['\r', key('return')],
    ['\n', key('enter')],
    ['\t', key('tab')],
    ['\b', key('backspace')],
    ['\x1b\b', key('backspace', { meta: true })],
    ['\x7f', key('backspace')],
    ['\x1b\x7f', key('backspace', { meta: true })],
    ['\x1b', key('escape')],
    [' ', key('space')],
    ['\x1b ', key('space', { meta: true })],
    ['\x1f', key('_', { ctrl: true })],
    ['\x01', key('a', { ctrl: true })],
    ['\x1a', key('z', { ctrl: true })],
    ['5', key('number')],
    ['q', key('q')],
    ['Q', key('q', { shift: true })],
    ['\x1ba', key('', { meta: true })],
    ['\x1bB', key('', { meta: true, shift: true })],
    ['\x1bb', key('left', { meta: true })],
    ['\x1bf', key('right', { meta: true })],
  ])('%j', (seq, expected) => {
    expect(keyOf(seq)).toEqual(expected)
  })

  test('Return drops its raw bytes', () => {
    expect((only('\r') as ParsedKey).raw).toBeUndefined()
  })

  test('two ESCs in one read are two Escape keys', () => {
    expect(parseAll('\x1b\x1b').map(i => (i as ParsedKey).name)).toEqual(['escape', 'escape'])
  })
})

describe('function and navigation keys', () => {
  test.each([
    ['\x1bOP', key('f1')],
    ['\x1bOS', key('f4')],
    ['\x1b[11~', key('f1')],
    ['\x1b[15~', key('f5')],
    ['\x1b[24~', key('f12')],
    ['\x1b[A', key('up')],
    ['\x1b[H', key('home')],
    ['\x1b[F', key('end')],
    ['\x1b[2~', key('insert')],
    ['\x1b[3~', key('delete')],
    ['\x1bOp', key('0')],
    ['\x1bOM', key('return')],
    ['\x1b[1;2A', key('up', { shift: true })],
    ['\x1b[1;3B', key('down', { meta: true })],
    ['\x1b[1;5A', key('up', { ctrl: true })],
    ['\x1b[1;9C', key('right', { super: true })],
    ['\x1b[5;5~', key('pageup', { ctrl: true })],
    ['\x1b[a', key('up', { shift: true })],
    ['\x1b[2$', key('insert', { shift: true })],
    ['\x1b[Z', key('tab', { shift: true })],
    ['\x1bOa', key('up', { ctrl: true })],
    ['\x1b[3^', key('delete', { ctrl: true })],
  ])('%j', (seq, expected) => {
    expect(keyOf(seq)).toEqual(expected)
  })

  test('an FN key carries its lookup code', () => {
    expect((only('\x1b[1;5A') as ParsedKey).code).toBe('[A')
    expect((only('\x1b[5;5~') as ParsedKey).code).toBe('[5~')
  })

  test.each([
    ['\x1b[1~', key('home')],
    ['\x1b[4~', key('end')],
    ['\x1b[5~', key('pageup')],
    ['\x1b[6~', key('pagedown')],
    ['\x1b[1;5D', key('left', { ctrl: true })],
    ['\x1b[1;5C', key('right', { ctrl: true })],
  ])('the nav-key override for %j drops the code', (seq, expected) => {
    const item = only(seq) as ParsedKey
    expect(keyOf(seq)).toEqual(expected)
    expect(item.code).toBeUndefined()
  })
})

describe('CSI u (kitty keyboard protocol)', () => {
  test.each([
    ['\x1b[13;2u', key('return', { shift: true })],
    ['\x1b[27u', key('escape')],
    ['\x1b[9;5u', key('tab', { ctrl: true })],
    ['\x1b[32;3u', key('space', { meta: true })],
    ['\x1b[127;9u', key('backspace', { super: true })],
    ['\x1b[97;5u', key('a', { ctrl: true })],
    ['\x1b[160u', key('\u00a0')],
  ])('%j', (seq, expected) => {
    expect(keyOf(seq)).toEqual(expected)
  })

  test('the keypad codepoints map to their digits and operators', () => {
    const names = Array.from({ length: 17 }, (_, i) => keyOf(`\x1b[${57399 + i}u`).name)
    expect(names).toEqual([
      '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
      '.', '/', '*', '-', '+', 'return', '=',
    ])
  })

  test('a codepoint that is not text has no name', () => {
    for (const cp of [1, 0x80, 0xd800, 0x110000, 0xf0000, 57441]) {
      expect([cp, keyOf(`\x1b[${cp}u`).name]).toEqual([cp, undefined])
    }
  })
})

describe('xterm modifyOtherKeys (CSI 27 ; mod ; code ~)', () => {
  test.each([
    ['\x1b[27;2;13~', key('return', { shift: true })],
    ['\x1b[27;5;65~', key('a', { ctrl: true })],
    ['\x1b[27;9;97~', key('a', { super: true })],
    ['\x1b[27;3;57414~', key('return', { meta: true })],
  ])('%j', (seq, expected) => {
    expect(keyOf(seq)).toEqual(expected)
  })
})
