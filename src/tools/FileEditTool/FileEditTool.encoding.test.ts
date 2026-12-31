// F1 / N2 — Edit and Patch on a file that is not UTF-8 (opencode comparison,
// 2026-12-12). Both edit a file in its own encoding: the one the model's last
// Read named (`encoding`), behind a lossless round-trip guard, and refuse —
// with a message naming `encoding` — when no Read named one. The controls pin
// what a UTF-8 or UTF-16LE file does.
//
// Before 2026-12-12 both decoded every file as UTF-8 (UTF-16LE with a BOM
// aside) and wrote the text back as UTF-8, so a Latin-1, Shift-JIS, UTF-16BE
// or binary file came back with every non-UTF-8 byte turned into U+FFFD
// (`ef bf bd`) — even when the edit touched one ASCII line.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { hex, useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('edit-encoding-')

const cat = (...parts: Array<string | number[]>): Buffer =>
  Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))))

// Latin-1 `name = "ação"` (61 E7 E3 6F) — invalid UTF-8.
const LATIN1 = cat('name = "a', [0xe7, 0xe3], 'o"\nmarker = 1\n')

// windows-1252: `name = "ação"\nprice = 10€\n` (€ is 0x80, which Latin-1 lacks).
const CP1252 = cat('name = "a', [0xe7, 0xe3], 'o"\nprice = 10', [0x80], '\n')
const CP1252_EDITED = cat('name = "a', [0xe7, 0xf5], 'es"\nprice = 10', [0x80], '\n')

// Shift-JIS: `title = 日本\nbody = テスト\n`.
const NIHON = [0x93, 0xfa, 0x96, 0x7b]
const GO = [0x8c, 0xea]
const TESUTO = [0x83, 0x65, 0x83, 0x58, 0x83, 0x67]
const SJIS = cat('title = ', NIHON, '\nbody = ', TESUTO, '\n')
const SJIS_EDITED = cat('title = ', NIHON, GO, '\nbody = ', TESUTO, '\n')

const utf16be = (s: string): Buffer => Buffer.from(s, 'utf16le').swap16()

describe('F1 non-UTF-8 bytes (G1)', () => {
  test('F1 Edit of an ASCII line in a Latin-1 file leaves the other bytes alone (or refuses)', async () => {
    const p = env.file('latin1.txt', LATIN1)
    await env.editError({ file_path: p, old_string: 'marker = 1', new_string: 'marker = 2' })
    // Either refused (file untouched) or only the marker changed — never U+FFFD (ef bf bd).
    expect(hex(p)).not.toContain('efbfbd')
    expect(hex(p)).toContain('61e7e36f')
  })

  test('F1 Patch of an ASCII line in a Latin-1 file leaves the other bytes alone (or refuses)', async () => {
    const p = env.file('latin1-patch.txt', LATIN1)
    await env.patchError(`*** Update File: ${p}\n@@\n-marker = 1\n+marker = 2`)
    expect(hex(p)).not.toContain('efbfbd')
    expect(hex(p)).toContain('61e7e36f')
  })

  test('F1 Edit of an ASCII marker inside a binary blob does not rewrite the binary bytes', async () => {
    const bin = cat(
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x80, 0x81, 0xc0, 0xfe, 0x00],
      '\nVERSION=1\n',
      [0x9f, 0x92, 0x96, 0xff],
    )
    const p = env.file('blob.bin', bin)
    await env.editError({ file_path: p, old_string: 'VERSION=1', new_string: 'VERSION=2' })
    expect(hex(p)).not.toContain('efbfbd')
  })

  test('control: Edit of a valid UTF-8 file keeps its multibyte bytes', async () => {
    const p = env.file('utf8.txt', 'name = "ação"\nmarker = 1\n')
    await env.edit({ file_path: p, old_string: 'marker = 1', new_string: 'marker = 2' })
    expect(readFileSync(p, 'utf8')).toBe('name = "ação"\nmarker = 2\n')
    expect(hex(p)).toContain('61c3a7c3a36f')
  })
})

describe('F1 through the real tools: Read with `encoding`, then Edit', () => {
  test('windows-1252: an Edit of the line holding ç changes only that line, in cp1252', async () => {
    const p = env.unread('cp1252.txt', CP1252)
    const shown = await env.read(p, { encoding: 'windows-1252' })
    expect(shown).toContain('ação') // the Read decodes; before 2026-12-12 the Edit corrupted the bytes
    await env.edit({ file_path: p, old_string: 'name = "ação"', new_string: 'name = "ações"' })
    expect(hex(p)).toBe(CP1252_EDITED.toString('hex'))
  })

  test('shift_jis: an Edit of the 日本 line changes only that line, in Shift-JIS', async () => {
    const p = env.unread('sjis.txt', SJIS)
    const shown = await env.read(p, { encoding: 'shift_jis' })
    expect(shown).toContain('日本')
    await env.edit({ file_path: p, old_string: 'title = 日本', new_string: 'title = 日本語' })
    expect(hex(p)).toBe(SJIS_EDITED.toString('hex'))
  })

  test('an Edit with no encoded Read of a non-UTF-8 file is refused naming `encoding`, file byte-identical', async () => {
    const p = env.unread('cp1252-default.txt', CP1252)
    await env.read(p) // a default (UTF-8) Read
    const error = await env.editError({ file_path: p, old_string: 'price = 10', new_string: 'price = 11' })
    expect(hex(p)).toBe(CP1252.toString('hex'))
    expect(error).toMatch(/encoding/)
  })

  test('windows-1252: an Edit adding a character cp1252 lacks is refused naming it, file byte-identical', async () => {
    const p = env.unread('cp1252-unencodable.txt', CP1252)
    await env.read(p, { encoding: 'windows-1252' })
    const error = await env.editError({ file_path: p, old_string: 'name = "ação"', new_string: 'name = "ação日"' })
    expect(error).toContain('日')
    expect(hex(p)).toBe(CP1252.toString('hex'))
  })

  test('windows-1252: an Edit keeps a byte cp1252 leaves undefined (0x81)', async () => {
    const p = env.unread('cp1252-undefined-byte.txt', cat('name = "a', [0xe7, 0xe3], 'o"\nodd = ', [0x81], '\n'))
    await env.read(p, { encoding: 'windows-1252' })
    await env.edit({ file_path: p, old_string: 'name = "ação"', new_string: 'name = "ações"' })
    expect(hex(p)).toBe(cat('name = "a', [0xe7, 0xf5], 'es"\nodd = ', [0x81], '\n').toString('hex'))
  })

  test('big5: a file with a Hong Kong character is edited, and keeps it', async () => {
    const SHUI_PO = [0xa4, 0xf4, 0x96, 0xf5] // 水埗, 埗 being the Hong Kong one
    const p = env.unread('big5-hk.txt', cat('site = ', SHUI_PO, '\nfloor = 1\n'))
    expect(await env.read(p, { encoding: 'big5' })).toContain('水埗')
    await env.edit({ file_path: p, old_string: 'floor = 1', new_string: 'floor = 2' })
    expect(hex(p)).toBe(cat('site = ', SHUI_PO, '\nfloor = 2\n').toString('hex'))
  })

  test('euc-jp: a file holding № by its second code is refused on Edit, file byte-identical', async () => {
    // Both ADE2 and 8FA2F1 read as №, and only the first is written.
    const bytes = cat('no = ', [0x8f, 0xa2, 0xf1], '\nmarker = 1\n')
    const p = env.unread('eucjp-second-code.txt', bytes)
    await env.read(p, { encoding: 'euc-jp' })
    const error = await env.editError({ file_path: p, old_string: 'marker = 1', new_string: 'marker = 2' })
    // The read-side round trip refuses it, before any write is attempted.
    expect(error).toMatch(/does not round-trip through euc-jp/)
    expect(hex(p)).toBe(bytes.toString('hex'))
  })

  test('a default Read of a non-UTF-8 file carries a note naming `encoding`', async () => {
    const p = env.unread('cp1252-note.txt', CP1252)
    const shown = await env.read(p)
    expect(shown).toContain('\uFFFD') // what a default Read shows, the reason for the note
    expect(shown).toMatch(/encoding/)
  })
})

describe('N2 UTF-16BE', () => {
  const BE = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be('a = 1\nb = 2\n')])
  const BE_EDITED = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be('a = 1\nb = 3\n')])

  test('N2 a UTF-16BE file is refused naming `encoding` until read with it', async () => {
    const p = env.unread('be-default.txt', BE)
    await env.read(p)
    const error = await env.editError({ file_path: p, old_string: 'b = 2', new_string: 'b = 3' })
    expect(hex(p)).toBe(BE.toString('hex'))
    expect(error).toMatch(/encoding/)
  })

  test('N2 read with encoding utf-16be, an Edit round-trips in UTF-16BE with its BOM', async () => {
    const p = env.unread('be-encoded.txt', BE)
    const shown = await env.read(p, { encoding: 'utf-16be' })
    expect(shown).toContain('b = 2')
    await env.edit({ file_path: p, old_string: 'b = 2', new_string: 'b = 3' })
    expect(hex(p)).toBe(BE_EDITED.toString('hex'))
  })
})

describe('BOM-less UTF-16', () => {
  // ASCII-only UTF-16 is valid UTF-8 (every other byte a NUL), so a decoder
  // trying UTF-8 first matched old_string against `k\0e\0y\0…` and refused
  // with a bare "not found", the recorded encoding never used.
  test('a BOM-less UTF-16LE ASCII file read with encoding utf-16le is edited in UTF-16LE', async () => {
    const p = env.unread('wide.txt', Buffer.from('key = 1\nother = 2\n', 'utf16le'))
    const shown = await env.read(p, { encoding: 'utf-16le' })
    expect(shown).toContain('key = 1') // the Read decodes it
    const error = await env.editError({ file_path: p, old_string: 'key = 1', new_string: 'key = 2' })
    expect(error).toBeNull()
    expect(hex(p)).toBe(Buffer.from('key = 2\nother = 2\n', 'utf16le').toString('hex'))
  })
})

describe('controls: the encodings Edit already handles', () => {
  test('control: a UTF-8 file read through the real Read edits byte for byte', async () => {
    const p = env.unread('utf8-real.txt', 'título = "ação"\nmarker = 1\n')
    await env.read(p)
    await env.edit({ file_path: p, old_string: 'marker = 1', new_string: 'marker = 2' })
    expect(readFileSync(p)).toEqual(Buffer.from('título = "ação"\nmarker = 2\n'))
  })

  test('control: a UTF-16LE file with a BOM edits in UTF-16LE and keeps the BOM', async () => {
    const le = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])
    const p = env.unread('le.txt', le('a = 1\nb = 2\n'))
    env.ctx().readFileState.set(p, {
      content: '\uFEFFa = 1\nb = 2\n',
      timestamp: Math.floor(Date.now() + 60_000),
      offset: undefined,
      limit: undefined,
    })
    await env.edit({ file_path: p, old_string: 'b = 2', new_string: 'b = 3' })
    expect(hex(p)).toBe(le('a = 1\nb = 3\n').toString('hex'))
  })
})
