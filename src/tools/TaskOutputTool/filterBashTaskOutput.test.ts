import { describe, expect, test } from 'bun:test'

import { filterBashTaskOutput } from 'src/tools/TaskOutputTool/filterBashTaskOutput.js'

const ANSI_GREEN = '\x1b[32m'
const ANSI_RESET = '\x1b[0m'

/** A long identical run and a colour code — what the generic floor exists for. */
const NOISY = [
  `${ANSI_GREEN}Downloading package${ANSI_RESET}`,
  ...Array.from({ length: 40 }, () => 'waiting for lock'),
  'done',
].join('\n')

describe('filterBashTaskOutput', () => {
  test('removes noise from a backgrounded run', () => {
    expect(filterBashTaskOutput(NOISY, 'some-unregistered-cmd', 0)).toBe('Downloading package\nwaiting for lock (×40)\ndone')
  })

  // The whole point of `callerBudgets: true`. A monitor task is read by polling
  // and its output only grows, so a head/tail cap would remove a DIFFERENT
  // middle on every read — including lines the model has never seen. This body
  // is far past FLOOR_CAP_LINES and must come back whole.
  test('never caps: a long body with nothing repeated is returned untouched', () => {
    const long = Array.from({ length: 240 }, (_, i) => `line ${i} of the log`).join('\n')
    expect(filterBashTaskOutput(long, 'some-unregistered-cmd', null)).toBe(long)
  })

  test('a task still running has no exit code, and that is not a failure', () => {
    // exitCode null → the success lane, which takes the colour out.
    expect(filterBashTaskOutput(NOISY, 'some-unregistered-cmd', null)).not.toContain(ANSI_GREEN)
  })

  test('a failed task is still cleaned up', () => {
    const filtered = filterBashTaskOutput(NOISY, 'some-unregistered-cmd', 1)
    expect(filtered.length).toBeLessThan(NOISY.length)
    // ERROR_FLOOR drops stripAnsi on purpose — the red on a failure is doing its job.
    expect(filtered).toContain(ANSI_GREEN)
  })

  test('passes through when there is no command to resolve a spec against', () => {
    expect(filterBashTaskOutput(NOISY, undefined, 0)).toBe(NOISY)
    expect(filterBashTaskOutput('', 'some-unregistered-cmd', 0)).toBe('')
  })

  test('progress goes here too, on a chain as well', () => {
    // A backgrounded run of `cd X && CMD` reaches the model through this
    // function alone.
    const printed = 'added 66 packages in 915ms\n\n24 packages are looking for funding\n  run `npm fund` for details\n'
    expect(filterBashTaskOutput(printed, 'cd /tmp && npm install', 0)).toBe('added 66 packages in 915ms\n')
  })
})
