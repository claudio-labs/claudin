// Pins initSinks ahead of its move to platform/ (plan: arch slice ownership,
// A4): it is the one call setup() and the subcommand entrypoints make to
// attach the error-log sink.
//
// The real attach is irreversible for the process (log.ts has no detach) and,
// once attached, every later logMCPError/logMCPDebug in the run would write
// under the developer's real cache dir. So the sink's initializer is spied and
// stubbed; what this pins is that initSinks delegates to it, once per call.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as errorLogSink from 'src/shared/errorLogSink.js'
import { initSinks } from 'src/platform/sinks.js'

const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

describe('initSinks', () => {
  test('initializes the error-log sink, once per call', () => {
    const init = spyOn(errorLogSink, 'initializeErrorLogSink').mockImplementation(() => {})
    spies.push(init)
    initSinks()
    expect(init).toHaveBeenCalledTimes(1)
    expect(init.mock.calls[0]).toEqual([])
    initSinks()
    expect(init).toHaveBeenCalledTimes(2)
  })

  test('returns nothing', () => {
    spies.push(spyOn(errorLogSink, 'initializeErrorLogSink').mockImplementation(() => {}))
    expect(initSinks()).toBeUndefined()
  })
})
