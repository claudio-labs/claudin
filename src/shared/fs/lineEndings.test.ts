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
})
