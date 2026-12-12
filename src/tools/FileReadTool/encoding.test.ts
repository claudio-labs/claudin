// encoding — the other half of Grep's `encoding`. A search that can reach a
// Shift-JIS or UTF-16 file is only half an answer if the follow-up read of
// that same file comes back as mojibake.
//
// Split out of the 2177-line FileReadTool.test.ts; the fixtures and the
// process-global env pair live in __testutils__/fileReadHarness.ts.

import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'fs'
import { join } from 'path'

import type { ToolUseContext } from 'src/tools/Tool.js'
import {
  getFsImplementation,
  setFsImplementation,
} from 'src/shared/fs/fsOperations.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import {
  fixtureDir,
  makeContext,
  useFileReadEnv,
  writeFixture,
} from 'src/tools/FileReadTool/__testutils__/fileReadHarness.js'

useFileReadEnv()

// ---------------------------------------------------------------------------
// encoding — the other half of Grep's `encoding`. A search that can reach a
// Shift-JIS or UTF-16 file is only half an answer if the follow-up read of
// that same file comes back as mojibake.
// ---------------------------------------------------------------------------

describe('FileReadTool — encoding', () => {
  const SOURCE = `export function wideHelper(id: string) {
  return 'ZQENCODED' + id
}

export class WideFactory {
  buildWidget() {
    return 'ZQENCODED'
  }
}
`

  function writeBufferFixture(name: string, buf: Buffer): string {
    const p = join(fixtureDir(), name)
    writeFileSync(p, buf)
    return p
  }

  async function readWith(
    filePath: string,
    input: Record<string, unknown>,
    context: ToolUseContext = makeContext(),
  ) {
    return FileReadTool.call(
      { file_path: filePath, ...input } as never,
      context,
      undefined as never,
      undefined as never,
    )
  }

  function textOf(data: unknown): string {
    const file = (data as { file?: { content?: string } }).file
    return file?.content ?? ''
  }

  function noteOf(data: unknown): string {
    const file = (data as { file?: { note?: string } }).file
    return file?.note ?? ''
  }

  test('a full read decodes UTF-16LE', async () => {
    const p = writeBufferFixture('enc-full.ts', Buffer.from(SOURCE, 'utf16le'))

    const plain = await readWith(p, {})
    expect(textOf(plain.data)).toContain('\u0000')

    const decoded = await readWith(p, { encoding: 'utf-16le' })
    expect(textOf(decoded.data)).toContain('export function wideHelper')
    expect(textOf(decoded.data)).not.toContain('\u0000')
  })

  test('symbol= finds and returns the symbol body', async () => {
    // The round trip Grep's symbols mode sets up: it names wideHelper, this is
    // the call that has to be able to open it.
    const p = writeBufferFixture('enc-symbol.ts', Buffer.from(SOURCE, 'utf16le'))

    const r = await readWith(p, { symbol: 'wideHelper', encoding: 'utf-16le' })
    const text = textOf(r.data)
    expect(text).toContain("return 'ZQENCODED' + id")
    expect(text).not.toContain('WideFactory')
  })

  test('symbol= without the label cannot find the symbol', async () => {
    const p = writeBufferFixture('enc-nosym.ts', Buffer.from(SOURCE, 'utf16le'))

    // The scan reads mojibake, finds no symbols, and the tool degrades to a
    // normal read rather than erroring — so the failure is silent content,
    // which is exactly what the label is for.
    const r = await readWith(p, { symbol: 'wideHelper' })
    expect(textOf(r.data)).not.toContain("return 'ZQENCODED' + id")
  })

  test('view=outline lists the symbols', async () => {
    const p = writeBufferFixture(
      'enc-outline.ts',
      Buffer.from(SOURCE, 'utf16le'),
    )

    const r = await readWith(p, { view: 'outline', encoding: 'utf-16le' })
    const text = JSON.stringify(r.data)
    expect(text).toContain('wideHelper')
    expect(text).toContain('WideFactory')
  })

  test('offset and limit select lines of the decoded text', async () => {
    const p = writeBufferFixture(
      'enc-range.ts',
      Buffer.from('l1\nl2\nl3\nl4\n', 'utf16le'),
    )

    const r = await readWith(p, { offset: 2, limit: 2, encoding: 'utf-16le' })
    const text = textOf(r.data)
    expect(text).toContain('l2')
    expect(text).toContain('l3')
    expect(text).not.toContain('l4')
  })

  test('a legacy single-byte encoding decodes', async () => {
    const p = writeBufferFixture(
      'enc-cp1252.txt',
      Buffer.from([0x80, 0x0a, 0x41, 0x0a]),
    )

    const r = await readWith(p, { encoding: 'windows-1252' })
    expect(textOf(r.data)).toContain('€')
  })

  test('an unknown label is an error naming valid ones', async () => {
    const p = writeBufferFixture('enc-bad.ts', Buffer.from(SOURCE, 'utf16le'))

    await expect(readWith(p, { encoding: 'utf16' })).rejects.toThrow(
      /Unknown encoding "utf16"/,
    )
  })

  test('the label is rejected before the file is even opened', async () => {
    await expect(
      readWith(join(fixtureDir(), 'does-not-exist-at-all.ts'), { encoding: 'utf16' }),
    ).rejects.toThrow(/Unknown encoding/)
  })

  test('an encoding read is never answered with the UTF-8 read dedup stub', async () => {
    // Both reads share path, offset and limit, which is exactly what the dedup
    // arm matches on. Without the encoding exclusion the second one comes back
    // as a file_unchanged stub pointing at the mojibake body.
    const p = writeBufferFixture('enc-dedup.ts', Buffer.from(SOURCE, 'utf16le'))
    const ctx = makeContext()

    const first = await readWith(p, {}, ctx)
    expect(textOf(first.data)).toContain('\u0000')

    const second = await readWith(p, { encoding: 'utf-16le' }, ctx)
    expect(textOf(second.data)).toContain('export function wideHelper')
    expect(JSON.stringify(second.data)).not.toContain('file_unchanged')
  })

  test('an explicit utf-8 label reads exactly like no label', async () => {
    const p = writeFixture('enc-plain.ts', SOURCE)

    const bare = await readWith(p, {})
    const labelled = await readWith(p, { encoding: 'utf-8' })
    expect(textOf(labelled.data)).toBe(textOf(bare.data))
  })

  test('the non-UTF-8 note of a ranged Read judges the bytes read, never the whole file', async () => {
    // A ranged Read streams and has no size cap: lines 100-102 of a multi-GB
    // log must not load all of it to decide the note. The whole-file read
    // here fails the way Node's does past 2 GiB.
    const head = Array.from({ length: 99 }, (_, i) => `line ${i + 1}`).join('\n')
    const tail = Array.from({ length: 100 }, (_, i) => `line ${i + 101}`).join('\n')
    // windows-1252 `café` on line 100.
    const p = writeBufferFixture(
      'enc-ranged-latin1.log',
      Buffer.concat([Buffer.from(`${head}\ncaf`), Buffer.from([0xe9]), Buffer.from(`\n${tail}\n`)]),
    )
    const real = getFsImplementation()
    const wholeReads: string[] = []
    setFsImplementation({
      ...real,
      readFileBytes: async (path: string, maxBytes?: number) => {
        if (maxBytes !== undefined) return real.readFileBytes(path, maxBytes)
        wholeReads.push(path)
        throw Object.assign(new RangeError('File size is greater than 2 GiB'), {
          code: 'ERR_FS_FILE_TOO_LARGE',
        })
      },
    })
    try {
      const r = await readWith(p, { offset: 100, limit: 3 })
      expect(textOf(r.data)).toContain('caf\uFFFD')
      expect(noteOf(r.data)).toMatch(/encoding/)
      expect(wholeReads).toEqual([])
    } finally {
      setFsImplementation(real)
    }
  })

  test('a UTF-8 file whose judged head ends inside a character gets no non-UTF-8 note', async () => {
    // The head judged is 1 MiB; `é` (c3 a9) straddles its end, and line 2
    // holds a U+FFFD of its own, which is what sends the Read to judge.
    const p = writeBufferFixture(
      'enc-cut-head.log',
      Buffer.from(`${'x'.repeat(1024 * 1024 - 1)}é\nline \uFFFD\n`),
    )
    const r = await readWith(p, { offset: 2, limit: 1 })
    expect(textOf(r.data)).toContain('line \uFFFD')
    expect(noteOf(r.data)).toBe('')
  })

  test('a Read whose bytes cannot be re-read for the note stands, with no note', async () => {
    const p = writeBufferFixture(
      'enc-note-unreadable.log',
      Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from('\nnext\n')]),
    )
    const real = getFsImplementation()
    setFsImplementation({
      ...real,
      readFileBytes: async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      },
    })
    try {
      const r = await readWith(p, { offset: 1, limit: 1 })
      expect(textOf(r.data)).toContain('caf\uFFFD')
      expect(noteOf(r.data)).toBe('')
    } finally {
      setFsImplementation(real)
    }
  })
})
