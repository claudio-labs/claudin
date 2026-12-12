import { describe, expect, test } from 'bun:test'
import { hasMixedLineEndings, restoreLineEndings } from 'src/shared/fs/lineEndings.js'

describe('hasMixedLineEndings', () => {
  test('true only when a CRLF line and an LF line are both there', () => {
    expect(hasMixedLineEndings('a\r\nb\n')).toBe(true)
    expect(hasMixedLineEndings('\na\r\n')).toBe(true)
    expect(hasMixedLineEndings('a\r\nb\r\n')).toBe(false)
    expect(hasMixedLineEndings('a\nb\n')).toBe(false)
    expect(hasMixedLineEndings('a')).toBe(false)
  })
})

describe('restoreLineEndings', () => {
  // CRLF is the dominant ending here; b is the one LF line.
  const rawOld = 'a\r\nb\nc\r\n'

  test('an unchanged file comes back byte for byte', () => {
    expect(restoreLineEndings(rawOld, 'a\nb\nc\n')).toBe(rawOld)
  })

  test('a changed line takes the ending of the line it replaces, not the dominant one', () => {
    expect(restoreLineEndings(rawOld, 'a\nB\nc\n')).toBe('a\r\nB\nc\r\n')
  })

  test('an added line takes the dominant ending', () => {
    expect(restoreLineEndings(rawOld, 'a\nb\nx\nc\n')).toBe('a\r\nb\nx\r\nc\r\n')
  })

  test('the new text decides whether the file ends with a newline', () => {
    expect(restoreLineEndings('a\r\nb\nc', 'a\nb\nC')).toBe('a\r\nb\nC')
    // The old last line gains the dominant ending (CRLF, two to one) once a line follows it.
    expect(restoreLineEndings('a\r\nb\r\nc\nd', 'a\nb\nc\nd\ne\n')).toBe('a\r\nb\r\nc\nd\r\ne\r\n')
  })

  test('stray CRLFs in the new text are not doubled', () => {
    expect(restoreLineEndings(rawOld, 'a\r\nB\r\nc\r\n')).toBe('a\r\nB\nc\r\n')
  })

  test('an untouched line between two changed ones keeps its own ending', () => {
    expect(restoreLineEndings(rawOld, 'A\nb\nC\n')).toBe('A\r\nb\nC\r\n')
  })

  test('past the diff bound with a line count that changed, the changed span takes the dominant ending', () => {
    // 1200 lines, every one changed and one added: no pairing is left to trust.
    const old = Array.from({ length: 1200 }, (_, i) => `line ${i}${i % 3 ? '\r\n' : '\n'}`).join('')
    const next = Array.from({ length: 1201 }, (_, i) => `LINE ${i}\n`).join('')
    expect(restoreLineEndings(old, next)).toBe(next.replaceAll('\n', '\r\n'))
  })

  // A line ending in a stray `\r` before its CRLF (`a\r\r\n`): the reader's
  // replaceAll('\r\n', '\n') leaves `a\r\n` in the content, the line `a\r`.
  // Folding that CRLF a second time made it `a`, written back as `a\r\n`.
  test('an untouched line ending in \\r\\r\\n keeps both carriage returns', () => {
    const old = 'a\r\r\nb\nc\r\n'
    const content = old.replaceAll('\r\n', '\n') // what readFileSyncForWrite hands the edit
    const edited = content.replace('b', 'B')
    expect(JSON.stringify(restoreLineEndings(old, edited))).toBe(JSON.stringify('a\r\r\nB\nc\r\n'))
  })

  // It runs synchronously on every write to a mixed-ending file (Edit, Patch,
  // Rename, a rollback). A whole-file Myers diff is O(N·D): 8k lines with 4k
  // changed took about 10 s, 20k/10k about 66 s, with the TUI frozen.
  test('an 8k-line mixed file after a 4k-line replace_all is restored well under 2 s, every line keeping its ending', () => {
    const lines = Array.from({ length: 8000 }, (_, i) => (i % 2 ? `foo ${i}` : `bar ${i}`))
    const old = lines.map((l, i) => l + (i % 3 ? '\r\n' : '\n')).join('')
    const edited = old.replaceAll('\r\n', '\n').replaceAll('foo', 'baz')

    const started = performance.now()
    const out = restoreLineEndings(old, edited)
    const elapsedMs = performance.now() - started

    expect(out).toBe(old.replaceAll('foo', 'baz'))
    expect(elapsedMs).toBeLessThan(2000)
  }, 120_000)
})
