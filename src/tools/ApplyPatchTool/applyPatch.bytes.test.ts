// F3 / F4 / F5 for Patch (opencode comparison, 2026-12-12): a Patch changes
// the lines its hunks name and no other byte. On main a hunk on line 1 drops
// the UTF-8 BOM (F3), a mixed-ending file is rewritten to its majority ending
// (F4), and a file with no final newline gains one (F5). Each red asserts the
// fixed behavior; the controls pin what stays as today.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { hex, raw, useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('patch-bytes-')
const j = (s: string) => JSON.stringify(s)

describe('F3 UTF-8 BOM', () => {
  test('F3 Patch replacing line 1 of a BOM file keeps the BOM', async () => {
    const p = env.file('bom-patch1.txt', '\uFEFFfirst\nsecond\n')
    const error = await env.patchError(`*** Update File: ${p}\n@@\n-first\n+FIRST\n second`)
    expect(error).toBeNull()
    expect(readFileSync(p, 'utf8').replace('\uFEFF', '')).toBe('FIRST\nsecond\n') // applied
    expect(hex(p).slice(0, 6)).toBe('efbbbf')
  })

  test('control: Patch replacing line 2 of a BOM file keeps the BOM', async () => {
    const p = env.file('bom-patch2.txt', '\uFEFFfirst\nsecond\n')
    await env.patch(`*** Update File: ${p}\n@@\n first\n-second\n+SECOND`)
    expect(readFileSync(p, 'utf8')).toBe('\uFEFFfirst\nSECOND\n')
  })
})

describe('F4 mixed line endings', () => {
  test('F4 Patch on a CRLF-majority file leaves its one LF line as LF', async () => {
    const p = env.file('mixed-crlf-patch.txt', 'a\r\nb\r\nc\nd\r\n')
    await env.patch(`*** Update File: ${p}\n@@\n-a\n+A\n b`)
    expect(raw(p)).toBe(j('A\r\nb\r\nc\nd\r\n'))
  })

  test('control: Patch on a pure CRLF file keeps CRLF everywhere', async () => {
    const p = env.file('crlf-patch.txt', 'a\r\nb\r\nc\r\n')
    await env.patch(`*** Update File: ${p}\n@@\n a\n-b\n+B`)
    expect(raw(p)).toBe(j('a\r\nB\r\nc\r\n'))
  })
})

describe('F5 trailing newline', () => {
  test('F5 Patch on a file with no trailing newline does not add one', async () => {
    const p = env.file('nonl-patch.txt', 'a\nb')
    await env.patch(`*** Update File: ${p}\n@@\n-a\n+A\n b`)
    expect(raw(p)).toBe(j('A\nb'))
  })

  test('control: Patch on a file WITH a trailing newline keeps exactly one', async () => {
    const p = env.file('nl-patch.txt', 'a\nb\n')
    await env.patch(`*** Update File: ${p}\n@@\n-a\n+A\n b`)
    expect(raw(p)).toBe(j('A\nb\n'))
  })
})
