import { describe, expect, test } from 'bun:test'

import { shouldRunStartupChecks } from 'src/agent/repl/replStartupGates.js'

describe('shouldRunStartupChecks', () => {
  test('runs checks after first message submission', () => {
    expect(shouldRunStartupChecks({
      hasStarted: false,
      hasHadFirstSubmission: true,
    })).toBe(true)
  })

  test('skips checks if already started', () => {
    expect(shouldRunStartupChecks({
      hasStarted: true,
      hasHadFirstSubmission: true,
    })).toBe(false)
  })

  test('does not run checks before first submission', () => {
    expect(shouldRunStartupChecks({
      hasStarted: false,
      hasHadFirstSubmission: false,
    })).toBe(false)
  })

  test('does not run checks when idle before first submission', () => {
    expect(shouldRunStartupChecks({
      hasStarted: false,
      hasHadFirstSubmission: false,
    })).toBe(false)
  })
})