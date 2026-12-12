// F3 / F4 / F5 for Patch (opencode comparison, 2026-12-12): a Patch changes
// the lines its hunks name and no other byte: a hunk on line 1 keeps the UTF-8
// BOM (F3), a mixed-ending file keeps each line's own ending (F4), and a file
// with no final newline does not gain one (F5). Before 2026-12-12 each of those
// was lost. The controls pin the cases Patch already handled.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'fs'
import { getFsImplementation, setFsImplementation } from 'src/shared/fs/fsOperations.js'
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

const BIN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x80, 0x81, 0xc0, 0xfe, 0x00, 0xff])

describe('a Patch that fails on a character a later file cannot hold', () => {
  // windows-1252 `name = "ação"\nmarker = 1\n`; ✓ has no byte in it.
  const CP1252 = Buffer.concat([Buffer.from('name = "a'), Buffer.from([0xe7, 0xe3]), Buffer.from('o"\nmarker = 1\n')])

  // The delete was staged from a lossy UTF-8 decode (readFileAsIs), and the
  // rollback wrote that text back: the binary returned as U+FFFD bytes.
  test('a deleted binary file comes back byte for byte', async () => {
    const bin = env.file('logo.png', BIN)
    const legacy = env.unread('legacy.txt', CP1252)
    await env.read(legacy, { encoding: 'windows-1252' })

    const error = await env.patchError(
      `*** Delete File: ${bin}\n*** Update File: ${legacy}\n@@\n-marker = 1\n+marker = \u2713`,
    )
    expect(error).not.toBeNull()
    expect(hex(legacy)).toBe(CP1252.toString('hex'))
    expect(existsSync(bin)).toBe(true)
    expect(hex(bin)).toBe(BIN.toString('hex'))
  })

  test('is refused before any file is written', async () => {
    const first = env.file('first.txt', 'a = 1\n')
    const longAgo = new Date('2020-01-01T00:00:00Z')
    utimesSync(first, longAgo, longAgo)
    env.markRead(first)
    const legacy = env.unread('legacy-late.txt', CP1252)
    await env.read(legacy, { encoding: 'windows-1252' })

    const error = await env.patchError(
      `*** Update File: ${first}\n@@\n-a = 1\n+a = 2\n*** Update File: ${legacy}\n@@\n-marker = 1\n+marker = \u2713`,
    )
    expect(error).toContain('\u2713')
    expect(readFileSync(first, 'utf8')).toBe('a = 1\n')
    // Not written and rolled back: never written at all.
    expect(statSync(first).mtimeMs).toBe(longAgo.getTime())
  })
})

describe('a Patch rolled back part-way', () => {
  test('a deleted binary file rolled back after a later file changed on disk comes back byte for byte', async () => {
    const bin = env.file('logo-rollback.png', BIN)
    const later = env.file('later.txt', 'a = 1\n')
    // The later file changes on disk right after the delete is written, so
    // its own re-check fails and the delete is rolled back.
    const real = getFsImplementation()
    setFsImplementation({
      ...real,
      unlinkSync: (path: string) => {
        real.unlinkSync(path)
        if (path === bin) writeFileSync(later, 'a = 99\n')
      },
    })
    try {
      const error = await env.patchError(
        `*** Delete File: ${bin}\n*** Update File: ${later}\n@@\n-a = 1\n+a = 2`,
      )
      expect(error).not.toBeNull()
    } finally {
      setFsImplementation(real)
    }
    expect(existsSync(bin)).toBe(true)
    expect(hex(bin)).toBe(BIN.toString('hex'))
  })
})
