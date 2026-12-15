// Cover for readEditContext.ts, written ahead of its move out of shared/
// (plan: arch slice ownership, A4). Pins the windowed scan the Edit/Write
// permission UI uses to show a match in context: the line offset it reports,
// the context window on both sides (including the one-chunk cap in each
// direction), the CRLF retry for a multi-line needle, a match straddling the
// 8 KB chunk boundary, the 10 MB scan cap, and readCapped's grow-and-cap read.
//
// Every file is real, under a mkdtemp dir. Nothing here is out of reach.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { open } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  CHUNK_SIZE,
  MAX_SCAN_BYTES,
  openForScan,
  readCapped,
  readEditContext,
  scanForContext,
} from 'src/tools/shared/readEditContext.js'

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'read-edit-context-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

let fileSeq = 0
function fixture(content: string | Buffer): string {
  const path = join(dir, `f${++fileSeq}.txt`)
  writeFileSync(path, content)
  return path
}

/** `row 01` … `row NN`, one per line, each line ending in `eol`. */
function rows(count: number, eol = '\n'): string {
  let out = ''
  for (let i = 1; i <= count; i++) out += `row ${String(i).padStart(2, '0')}${eol}`
  return out
}

/** The LF text of rows a..b inclusive, each ending in a newline. */
function rowSpan(a: number, b: number): string {
  let out = ''
  for (let i = a; i <= b; i++) out += `row ${String(i).padStart(2, '0')}\n`
  return out
}

describe('constants', () => {
  test('the scan reads 8 KB chunks and stops at 10 MB', () => {
    expect(CHUNK_SIZE).toBe(8 * 1024)
    expect(MAX_SCAN_BYTES).toBe(10 * 1024 * 1024)
  })
})

describe('openForScan', () => {
  test('a missing file is null, not an error', async () => {
    expect(await openForScan(join(dir, 'missing.txt'))).toBeNull()
    expect(await readEditContext(join(dir, 'missing.txt'), 'x')).toBeNull()
  })

  test('any other open failure is thrown', async () => {
    const file = fixture('plain')
    const err = await openForScan(join(file, 'child')).catch((e: unknown) => e)
    expect((err as NodeJS.ErrnoException).code).toBe('ENOTDIR')
  })

  test('an existing file opens for reading and the caller owns the handle', async () => {
    const handle = await openForScan(fixture('hello'))
    expect(handle).not.toBeNull()
    const { bytesRead } = await handle!.read(Buffer.alloc(5), 0, 5, 0)
    expect(bytesRead).toBe(5)
    await handle!.close()
  })
})

describe('readEditContext — the window around a match', () => {
  test('an empty needle matches nothing and reports line 1', async () => {
    expect(await readEditContext(fixture(rows(5)), '')).toEqual({ content: '', lineOffset: 1, truncated: false })
  })

  test('three lines of context on each side by default', async () => {
    const ctx = await readEditContext(fixture(rows(20)), 'row 10')
    expect(ctx).toEqual({ content: rowSpan(7, 13), lineOffset: 7, truncated: false })
  })

  test('contextLines widens and narrows the window', async () => {
    const path = fixture(rows(20))
    expect(await readEditContext(path, 'row 10', 1)).toEqual({ content: rowSpan(9, 11), lineOffset: 9, truncated: false })
    expect(await readEditContext(path, 'row 10', 0)).toEqual({ content: rowSpan(10, 10), lineOffset: 10, truncated: false })
    expect(await readEditContext(path, 'row 10', 5)).toEqual({ content: rowSpan(5, 15), lineOffset: 5, truncated: false })
  })

  test('a match on the first line has no leading context', async () => {
    const ctx = await readEditContext(fixture(rows(10)), 'row 01')
    expect(ctx).toEqual({ content: rowSpan(1, 4), lineOffset: 1, truncated: false })
  })

  test('a match on a last line with no newline ends the window at EOF', async () => {
    const ctx = await readEditContext(fixture(`${rows(9)}row 10`), 'row 10')
    expect(ctx).toEqual({ content: `${rowSpan(7, 9)}row 10`, lineOffset: 7, truncated: false })
  })

  test('a match inside a line widens to whole lines', async () => {
    const ctx = await readEditContext(fixture(rows(12)), 'w 06', 0)
    expect(ctx).toEqual({ content: 'row 06\n', lineOffset: 6, truncated: false })
  })

  test('the first occurrence wins', async () => {
    const ctx = await readEditContext(fixture('alpha\ntarget\nbeta\ntarget\ngamma\n'), 'target', 0)
    expect(ctx).toEqual({ content: 'target\n', lineOffset: 2, truncated: false })
  })

  test('a multi-line needle matches as-is in an LF file', async () => {
    const ctx = await readEditContext(fixture(rows(12)), 'row 05\nrow 06', 1)
    expect(ctx).toEqual({ content: rowSpan(4, 7), lineOffset: 4, truncated: false })
  })

  test('a multi-line LF needle finds its CRLF form, and the window comes back as LF', async () => {
    const ctx = await readEditContext(fixture(rows(12, '\r\n')), 'row 05\nrow 06')
    expect(ctx).toEqual({ content: rowSpan(2, 9), lineOffset: 2, truncated: false })
  })

  test('a single-line needle in a CRLF file needs no retry and comes back as LF', async () => {
    const ctx = await readEditContext(fixture(rows(12, '\r\n')), 'row 08', 1)
    expect(ctx).toEqual({ content: rowSpan(7, 9), lineOffset: 7, truncated: false })
  })

  test('a needle absent from a small file: empty, line 1, not truncated', async () => {
    expect(await readEditContext(fixture(rows(30)), 'row 99')).toEqual({ content: '', lineOffset: 1, truncated: false })
    expect(await readEditContext(fixture(rows(30, '\r\n')), 'row 98\nrow 99')).toEqual({
      content: '',
      lineOffset: 1,
      truncated: false,
    })
  })
})

describe('readEditContext — chunked scan', () => {
  test('a needle straddling the 8 KB boundary is found with the right line', async () => {
    // 81 lines of 100 bytes reach 8100; one 85-byte line puts the needle's
    // line at byte 8185, so its 26 bytes cross 8192.
    const filler = `${'x'.repeat(99)}\n`.repeat(81) + `${'y'.repeat(84)}\n`
    const needle = 'BOUNDARY-NEEDLE-0123456789'
    const after = 'tail 1\ntail 2\ntail 3\ntail 4\n'
    const ctx = await readEditContext(fixture(`${filler}${needle}\n${after}`), needle)
    expect(8100 + 85).toBeLessThan(CHUNK_SIZE)
    expect(8100 + 85 + needle.length).toBeGreaterThan(CHUNK_SIZE)
    expect(ctx).toEqual({
      content: `${'x'.repeat(99)}\n${'x'.repeat(99)}\n${'y'.repeat(84)}\n${needle}\ntail 1\ntail 2\ntail 3\n`,
      lineOffset: 80,
      truncated: false,
    })
  })

  test('a match many chunks in counts the lines of every chunk it discarded', async () => {
    let text = ''
    for (let i = 1; i <= 3000; i++) text += `line ${i} ${'.'.repeat(40)}\n`
    const ctx = await readEditContext(fixture(text), 'line 2500 ', 1)
    expect(ctx?.lineOffset).toBe(2499)
    expect(ctx?.content).toBe(`line 2499 ${'.'.repeat(40)}\nline 2500 ${'.'.repeat(40)}\nline 2501 ${'.'.repeat(40)}\n`)
  })

  test('a multi-line CRLF match past the first chunk keeps its line number', async () => {
    let text = ''
    for (let i = 1; i <= 1000; i++) text += `entry ${i} ${'-'.repeat(30)}\r\n`
    const ctx = await readEditContext(fixture(text), `entry 700 ${'-'.repeat(30)}\nentry 701`, 0)
    expect(ctx?.lineOffset).toBe(700)
    expect(ctx?.content).toBe(`entry 700 ${'-'.repeat(30)}\nentry 701 ${'-'.repeat(30)}\n`)
  })

  test('context reaches back and forward at most one chunk, through a buffer larger than the scan buffer', async () => {
    // Lines of 4000 chars + '\n'; line k is filled with letter k. The needle
    // opens line 10, so three lines back (~12 KB) is past the one-chunk
    // backward read: the window starts 8192 bytes before the match, mid-line 7.
    const line = (k: number, body = String.fromCharCode(96 + k).repeat(4000)) => `${body}\n`
    let text = ''
    for (let k = 1; k <= 9; k++) text += line(k)
    text += line(10, `NEEDLE${'j'.repeat(3994)}`)
    for (let k = 11; k <= 14; k++) text += line(k)
    const ctx = await readEditContext(fixture(text), 'NEEDLE')
    expect(ctx).not.toBeNull()
    expect(ctx!.truncated).toBe(false)
    expect(ctx!.lineOffset).toBe(7)
    expect(ctx!.content.length).toBe(CHUNK_SIZE + 'NEEDLE'.length + CHUNK_SIZE)
    expect(ctx!.content).toBe(
      'g'.repeat(189) +
        '\n' +
        'h'.repeat(4000) +
        '\n' +
        'i'.repeat(4000) +
        '\n' +
        `NEEDLE${'j'.repeat(3994)}\n` +
        'k'.repeat(4000) +
        '\n' +
        'l'.repeat(196),
    )
  })

  test('a needle absent from more than 10 MB stops at the cap and says truncated', async () => {
    const path = fixture(Buffer.alloc(MAX_SCAN_BYTES + CHUNK_SIZE, 'a'))
    expect(await readEditContext(path, 'zzz')).toEqual({ content: '', lineOffset: 1, truncated: true })
  })

  test('a match past the 10 MB cap is not found', async () => {
    const path = fixture(Buffer.concat([Buffer.alloc(MAX_SCAN_BYTES + CHUNK_SIZE, 'a'), Buffer.from('\nlate\n')]))
    expect(await readEditContext(path, 'late')).toEqual({ content: '', lineOffset: 1, truncated: true })
  })
})

describe('scanForContext', () => {
  test('works on a handle the caller opened and leaves it open', async () => {
    const handle = await open(fixture(rows(8)), 'r')
    try {
      expect(await scanForContext(handle, 'row 04', 1)).toEqual({ content: rowSpan(3, 5), lineOffset: 3, truncated: false })
      // Still usable: the scan does not close it.
      expect((await handle.stat()).size).toBe(rows(8).length)
      expect(await scanForContext(handle, '', 1)).toEqual({ content: '', lineOffset: 1, truncated: false })
    } finally {
      await handle.close()
    }
  })
})

describe('readCapped', () => {
  async function capped(content: string | Buffer): Promise<string | null> {
    const handle = await open(fixture(content), 'r')
    try {
      return await readCapped(handle)
    } finally {
      await handle.close()
    }
  }

  test('reads a small file whole', async () => {
    expect(await capped('one\ntwo\n')).toBe('one\ntwo\n')
  })

  test('an empty file is the empty string', async () => {
    expect(await capped('')).toBe('')
  })

  test('CRLF becomes LF; a lone CR stays', async () => {
    expect(await capped('a\r\nb\rc\r\n')).toBe('a\nb\rc\n')
  })

  test('a file larger than one chunk grows the buffer and reads every byte', async () => {
    let text = ''
    for (let i = 0; i < 2000; i++) text += `${i}:${'z'.repeat(i % 37)}\n`
    expect(text.length).toBeGreaterThan(CHUNK_SIZE * 4)
    expect(await capped(text)).toBe(text)
  })

  test('a file of exactly 10 MB is read; one byte more is null', async () => {
    const atCap = await capped(Buffer.alloc(MAX_SCAN_BYTES, 'q'))
    expect(atCap?.length).toBe(MAX_SCAN_BYTES)
    expect(await capped(Buffer.alloc(MAX_SCAN_BYTES + 1, 'q'))).toBeNull()
  })

  test('a directory handle fails the read rather than returning text', async () => {
    const sub = join(dir, 'a-dir')
    mkdirSync(sub, { recursive: true })
    const handle = await open(sub, 'r')
    try {
      const err = await readCapped(handle).catch((e: unknown) => e)
      expect((err as NodeJS.ErrnoException).code).toBe('EISDIR')
    } finally {
      await handle.close()
    }
  })
})
