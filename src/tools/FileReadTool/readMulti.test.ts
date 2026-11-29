// recordedReadTargets: a Read input as a transcript stores it — the model's
// own arguments, never parsed — read the way the flag-on schema reads them.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  isBatchReadInput,
  readMultiEnabledAtLoad,
  readPathsOf,
  recordedReadTargets,
  singleEntryAsFilePath,
} from 'src/tools/FileReadTool/readMulti.js'

describe('recordedReadTargets', () => {
  test('a Codex single Read stays single: its placeholders are absent', () => {
    // Strict mode sends every property, so under the batch-capable schema a
    // single Read is stored with the batch fields filled by placeholders.
    for (const placeholder of [null, '', []]) {
      const targets = recordedReadTargets({
        file_path: '/r/a.ts',
        file_paths: placeholder,
        symbol: placeholder,
        view: null,
      })
      expect(targets).toEqual({ file_path: '/r/a.ts' })
      expect(isBatchReadInput(targets)).toBe(false)
      expect(readPathsOf(targets)).toEqual(['/r/a.ts'])
    }
  })

  test('a batch keeps its paths and its symbols', () => {
    const batch = recordedReadTargets({
      file_path: null,
      file_paths: ['/r/a.ts', '/r/b.ts'],
      symbol: ['x', 'y'],
    })
    expect(batch).toEqual({ file_paths: ['/r/a.ts', '/r/b.ts'], symbol: ['x', 'y'] })
    expect(isBatchReadInput(batch)).toBe(true)
    expect(recordedReadTargets({ file_path: '/r/a.ts', symbol: 'x' })).toEqual({
      file_path: '/r/a.ts',
      symbol: 'x',
    })
  })

  test('a value of a type the schema refuses is absent', () => {
    expect(
      recordedReadTargets({ file_path: 7, file_paths: ['/r/a.ts', 3], symbol: [1] }),
    ).toEqual({})
    expect(recordedReadTargets({ file_paths: '/r/a.ts' })).toEqual({})
    for (const input of [undefined, null, 'Read', 42]) {
      expect(recordedReadTargets(input)).toEqual({})
    }
  })

  test('a one-entry file_paths is the single Read the tool made of it', () => {
    // The schema reads it as file_path, so the result carries no `==> path <==`
    // header: a walker treating it as a batch would credit nothing on resume.
    for (const file_path of [undefined, null, '']) {
      const targets = recordedReadTargets({ file_path, file_paths: ['/r/a.ts'], view: 'full' })
      expect(targets).toEqual({ file_path: '/r/a.ts' })
      expect(isBatchReadInput(targets)).toBe(false)
    }
  })

  test('under CLAUDIN_READ_GLOBS one entry is a glob, and stays a batch', () => {
    const prior = process.env.CLAUDIN_READ_GLOBS
    process.env.CLAUDIN_READ_GLOBS = '1'
    try {
      const targets = recordedReadTargets({ file_paths: ['/r/src/*.ts'] })
      expect(targets).toEqual({ file_paths: ['/r/src/*.ts'] })
      expect(isBatchReadInput(targets)).toBe(true)
    } finally {
      if (prior === undefined) delete process.env.CLAUDIN_READ_GLOBS
      else process.env.CLAUDIN_READ_GLOBS = prior
    }
  })
})

describe('readMultiEnabledAtLoad', () => {
  // The batch Read is on by default; only an explicit falsy value is the
  // killswitch. A value that is neither — a typo — leaves it on, as unset does.
  const ENV = 'CLAUDIN_READ_MULTI'
  let prior: string | undefined

  beforeEach(() => {
    prior = process.env[ENV]
  })
  afterEach(() => {
    if (prior === undefined) delete process.env[ENV]
    else process.env[ENV] = prior
  })

  test('unset, or any value that is not falsy, is on', () => {
    delete process.env[ENV]
    expect(readMultiEnabledAtLoad()).toBe(true)
    for (const value of ['1', 'true', 'yes', 'on', '', 'maybe']) {
      process.env[ENV] = value
      expect({ value, on: readMultiEnabledAtLoad() }).toEqual({ value, on: true })
    }
  })

  test('0, false, no and off are the killswitch', () => {
    for (const value of ['0', 'false', 'no', 'off', ' OFF ']) {
      process.env[ENV] = value
      expect({ value, on: readMultiEnabledAtLoad() }).toEqual({ value, on: false })
    }
  })
})

describe('singleEntryAsFilePath', () => {
  test('file_path with the same one-entry file_paths is one Read, the other fields kept', () => {
    expect(singleEntryAsFilePath({ file_path: '/a.ts', file_paths: ['/a.ts'], offset: 3 }, false)).toEqual({
      file_path: '/a.ts',
      offset: 3,
    })
  })

  test('a lone one-entry file_paths becomes file_path', () => {
    expect(singleEntryAsFilePath({ file_paths: ['/a.ts'] }, false)).toEqual({ file_path: '/a.ts' })
  })

  test('a different file_path beside it is left for the shape refusal', () => {
    const input = { file_path: '/a.ts', file_paths: ['/b.ts'] }
    expect(singleEntryAsFilePath(input, false)).toBe(input)
  })

  test('under globs a one-entry list stays a batch', () => {
    const input = { file_path: '/a.ts', file_paths: ['/a.ts'] }
    expect(singleEntryAsFilePath(input, true)).toBe(input)
  })
})
