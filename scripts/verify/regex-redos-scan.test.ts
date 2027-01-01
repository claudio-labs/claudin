/**
 * Build-time ReDoS safety scan for bash-output-filter regex patterns.
 *
 * Validates every pattern of the progress table (src/tools/shared/outputFilter/Bash/progress.ts)
 * against the isSafeRegex heuristics that gate the user's own filters.
 */
import { describe, expect, test } from 'bun:test'
import { PROGRESS_ROWS } from 'src/tools/shared/outputFilter/Bash/progress.js'
import { isSafeRegex } from 'src/tools/shared/outputFilter/Bash/userFilters.js'

describe('regex-redos-scan', () => {
  test('isSafeRegex rejects nested quantifiers', () => {
    expect(isSafeRegex('(a+)+')).toBe(false)
    expect(isSafeRegex('(a*)*')).toBe(false)
    expect(isSafeRegex('(a+)*')).toBe(false)
  })

  test('isSafeRegex rejects quantified overlapping alternation', () => {
    expect(isSafeRegex('(a|a)+')).toBe(false)
    expect(isSafeRegex('(x|x)*')).toBe(false)
  })

  test('isSafeRegex accepts safe patterns', () => {
    expect(isSafeRegex('^npm$')).toBe(true)
    expect(isSafeRegex('\\d+')).toBe(true)
    expect(isSafeRegex('[a-z]+\\s*=\\s*')).toBe(true)
  })

  test('isSafeRegex rejects star-of-star', () => {
    expect(isSafeRegex('.*\\s*.*')).toBe(false)
    expect(isSafeRegex('.*.*')).toBe(false)
  })

  test('every pattern of the progress table is safe', () => {
    for (const [command, progress] of PROGRESS_ROWS) {
      for (const pattern of [command, ...progress]) expect(isSafeRegex(pattern.source), String(pattern)).toBe(true)
    }
  })
})
