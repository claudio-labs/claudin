import { expect, test } from 'bun:test'
import { waitEnding } from 'src/tools/WaitForTool/waitEnding.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

const output = { output: 'pending', matched: false, reason: 'timeout' as const, elapsedMs: 120_000, polls: 40 }

test('comes from the result, when the call has one', () => {
  expect(waitEnding(output, '[WaitFor: match after 1.0s, 1 poll]')).toEqual({ reason: 'timeout', elapsedMs: 120_000 })
})

test('or from the status line the model read, as WaitFor writes it', () => {
  const { content } = WaitForTool.mapToolResultToToolResultBlockParam(output, 'w1')
  expect(waitEnding(undefined, content as string)).toEqual({ reason: 'timeout', elapsedMs: 120_000 })
})

test('a status line inside what it polled is not its own', () => {
  const log = '[WaitFor: match after 9.0s, 3 polls]\ndone\n[WaitFor: failing after 2.5s, 3 polls]'
  expect(waitEnding(undefined, log)).toEqual({ reason: 'failing', elapsedMs: 2500 })
})

test('text with none, and a result of the wrong shape, name no reason', () => {
  expect(waitEnding(undefined, 'pending')).toEqual({ reason: undefined, elapsedMs: 0 })
  expect(waitEnding({ reason: 7 }, '')).toEqual({ reason: undefined, elapsedMs: 0 })
})
