// Census 11-28, finding 5: a Haiku Read sent `file_path` plus the same path as
// a one-entry `file_paths`, and got zod's opaque "Too small" instead of one
// Read, since the fold kept the input whenever `file_path` was set.
import { describe, expect, test } from 'bun:test'
import { singleEntryAsFilePath } from 'src/tools/FileReadTool/readMulti.js'

describe('file_path with the same one-entry file_paths is one Read', () => {
  test('same path → a single Read, the other fields kept', () => {
    expect(singleEntryAsFilePath({ file_path: '/a.ts', file_paths: ['/a.ts'], offset: 3 }, false)).toEqual({
      file_path: '/a.ts',
      offset: 3,
    })
  })

  test('control: a lone one-entry file_paths still becomes file_path', () => {
    expect(singleEntryAsFilePath({ file_paths: ['/a.ts'] }, false)).toEqual({ file_path: '/a.ts' })
  })

  test('control: a different file_path beside it is left for the shape refusal', () => {
    const input = { file_path: '/a.ts', file_paths: ['/b.ts'] }
    expect(singleEntryAsFilePath(input, false)).toBe(input)
  })

  test('control: under globs a one-entry list stays a batch', () => {
    const input = { file_path: '/a.ts', file_paths: ['/a.ts'] }
    expect(singleEntryAsFilePath(input, true)).toBe(input)
  })
})
