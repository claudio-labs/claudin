import { describe, expect, test } from 'bun:test'

import { exitStatus, overLimit, parseCounts, parsePs, processTree, split, TEST_FILE_RE, workerCount } from './test-parallel.js'

describe('workerCount', () => {
  const PLENTY = 1_000_000

  test('is 80% of the cores, floored, and never below one', () => {
    expect(workerCount(16, PLENTY, 2000)).toBe(12)
    expect(workerCount(4, PLENTY, 2000)).toBe(3)
    expect(workerCount(2, PLENTY, 2000)).toBe(1)
    expect(workerCount(1, PLENTY, 2000)).toBe(1)
  })

  test('is capped by half the available memory at 2 GB a worker', () => {
    // This box with 32 GB free: 16 cores would allow 12, memory allows 8.
    expect(workerCount(16, 32_768, 2000)).toBe(8)
    // A CI runner: 4 vCPUs and ~14 GB free.
    expect(workerCount(4, 14_336, 2000)).toBe(3)
    expect(workerCount(16, 1_000, 2000)).toBe(1)
  })

  test('never exceeds the file count', () => {
    expect(workerCount(16, PLENTY, 5)).toBe(5)
  })
})

describe('split', () => {
  const files = ['src/b.test.ts', 'src/a.test.ts', 'scripts/c.test.ts', 'src/d.test.tsx', 'src/e.test.ts']

  test('is disjoint and covers every file', () => {
    const groups = split(files, 3)
    expect(groups.flat().sort()).toEqual([...files].sort())
    expect(new Set(groups.flat()).size).toBe(files.length)
  })

  test('does not depend on the input order', () => {
    expect(split([...files].reverse(), 3)).toEqual(split(files, 3))
  })

  test('deals the neighbours of one directory into different workers', () => {
    const repl = ['src/agent/repl/REPL.a.test.tsx', 'src/agent/repl/REPL.b.test.tsx', 'src/agent/repl/REPL.c.test.tsx']
    expect(split(repl, 3).map(group => group.length)).toEqual([1, 1, 1])
  })

  test('drops the workers more files would have needed', () => {
    expect(split(['src/a.test.ts'], 4)).toEqual([['src/a.test.ts']])
  })
})

describe('TEST_FILE_RE', () => {
  test.each(['src/a.test.ts', 'src/a.test.tsx', 'src/a_test.js', 'src/a.spec.mjs', 'scripts/b/c.spec.cjs'])(
    '%s is a test file',
    path => {
      expect(TEST_FILE_RE.test(path)).toBe(true)
    },
  )

  test.each(['src/a.ts', 'src/atest.ts', 'src/__snapshots__/a.test.ts.snap', 'src/a.test.json', 'src/__testutils__/fixtures.ts'])(
    '%s is not',
    path => {
      expect(TEST_FILE_RE.test(path)).toBe(false)
    },
  )
})

describe('parseCounts', () => {
  test('reads the summary bun prints last', () => {
    const output = [
      'src/x.test.ts:',
      '(pass) a > b [1.00ms]',
      '',
      ' 25658 pass',
      ' 99 skip',
      ' 2 fail',
      ' 61840 expect() calls',
      'Ran 25759 tests across 1621 files. [1016.36s]',
    ].join('\n')
    expect(parseCounts(output)).toEqual({ pass: 25658, fail: 2, skip: 99, tests: 25759, files: 1621 })
  })

  test('a worker that died before its summary counts nothing', () => {
    expect(parseCounts('src/x.test.ts:\n(pass) a [1.00ms]\n')).toEqual({ pass: 0, fail: 0, skip: 0, tests: 0, files: 0 })
  })
})

describe('exitStatus', () => {
  test('follows the exit codes, not the fail counts', () => {
    expect(exitStatus([0, 0, 0])).toBe(0)
    // A file that cannot load: bun exits 1 and reports 0 fail.
    expect(exitStatus([0, 1, 0])).toBe(1)
  })
})

describe('processTree', () => {
  const rows = parsePs(['    1     0   1000', '  100     1 204800', '  101   100  10240', '  102   101   5120', '  200     1 409600', ''].join('\n'))

  test('parsePs reads pid, ppid and rss, and skips blank lines', () => {
    expect(rows).toHaveLength(5)
    expect(rows[1]).toEqual({ pid: 100, ppid: 1, rssKb: 204800 })
  })

  test('sums a worker and every descendant, and no one else', () => {
    expect(processTree(rows, 100)).toEqual({ pids: [100, 101, 102], mb: 215 })
  })

  test('a worker that has exited holds nothing', () => {
    expect(processTree(rows, 999)).toEqual({ pids: [], mb: 0 })
  })
})

describe('overLimit', () => {
  test('kills a worker past its own cap first', () => {
    const verdict = overLimit(new Map([[11, 1000], [12, 4500]]), 4096, 100_000)
    expect(verdict?.worker).toBe(12)
    expect(verdict?.reason).toContain('4500 MB, over the 4096 MB per-worker cap')
  })

  test('kills the largest once the workers together pass the ceiling', () => {
    const verdict = overLimit(new Map([[11, 3000], [12, 3500], [13, 2000]]), 4096, 8000)
    expect(verdict?.worker).toBe(12)
    expect(verdict?.reason).toContain('the workers reached 8500 MB, over the 8000 MB ceiling')
  })

  test('leaves workers under both limits alone', () => {
    expect(overLimit(new Map([[11, 3000], [12, 3500]]), 4096, 8000)).toBeNull()
    expect(overLimit(new Map(), 4096, 8000)).toBeNull()
  })
})
