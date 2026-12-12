// F4 for Edit (opencode comparison, 2026-12-12): a file with MIXED line
// endings keeps every untouched line's own ending. On main Edit counts CRLF
// against LF, picks the majority (a tie goes LF) and rewrites EVERY line to
// it. The fix diffs the lines and copies each unchanged line's ending, so
// these reds pass then; the controls pin the uniform-ending, BOM and
// final-newline behavior that stays byte for byte as today.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { hex, raw, useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('edit-endings-')
const j = (s: string) => JSON.stringify(s)

describe('F4 mixed line endings', () => {
  test('F4 Edit on a CRLF-majority file leaves its one LF line as LF', async () => {
    const p = env.file('mixed-crlf.txt', 'a\r\nb\r\nc\nd\r\n')
    await env.edit({ file_path: p, old_string: 'a', new_string: 'A' })
    expect(raw(p)).toBe(j('A\r\nb\r\nc\nd\r\n'))
  })

  test('F4 Edit on an LF-majority file leaves its one CRLF line as CRLF', async () => {
    const p = env.file('mixed-lf.txt', 'a\nb\nc\r\nd\n')
    await env.edit({ file_path: p, old_string: 'a', new_string: 'A' })
    expect(raw(p)).toBe(j('A\nb\nc\r\nd\n'))
  })

  test('F4 Edit on a 1:1 tie keeps the CRLF line (tie goes LF on main)', async () => {
    const p = env.file('mixed-tie.txt', 'a\r\nb\n')
    await env.edit({ file_path: p, old_string: 'b', new_string: 'B' })
    expect(raw(p)).toBe(j('a\r\nB\n'))
  })

  test('an untouched line ending in a stray \\r before its CRLF keeps both carriage returns', async () => {
    const p = env.file('mixed-stray-cr.txt', 'a\r\r\nb\nc\r\n')
    await env.edit({ file_path: p, old_string: 'b', new_string: 'B' })
    expect(raw(p)).toBe(j('a\r\r\nB\nc\r\n'))
  })

  test('control: Edit on a pure CRLF file keeps CRLF everywhere', async () => {
    const p = env.file('crlf.txt', 'a\r\nb\r\nc\r\n')
    await env.edit({ file_path: p, old_string: 'b', new_string: 'B\nB2' })
    expect(raw(p)).toBe(j('a\r\nB\r\nB2\r\nc\r\n'))
  })

  test('control: Edit on a pure LF file keeps LF everywhere', async () => {
    const p = env.file('lf.txt', 'a\nb\nc\n')
    await env.edit({ file_path: p, old_string: 'b', new_string: 'B\nB2' })
    expect(raw(p)).toBe(j('a\nB\nB2\nc\n'))
  })
})

describe('F3 / F5 controls for Edit', () => {
  test('control: Edit replacing the first word of a BOM file keeps the BOM', async () => {
    const p = env.file('bom-edit.txt', '\uFEFFfirst\nsecond\n')
    await env.edit({ file_path: p, old_string: 'first', new_string: 'FIRST' })
    expect(hex(p).slice(0, 6)).toBe('efbbbf')
    expect(readFileSync(p, 'utf8')).toBe('\uFEFFFIRST\nsecond\n')
  })

  test('control: Edit on a file with no trailing newline does not add one', async () => {
    const p = env.file('nonl-edit.txt', 'a\nb')
    await env.edit({ file_path: p, old_string: 'a', new_string: 'A' })
    expect(raw(p)).toBe(j('A\nb'))
  })
})
