import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import { Box, createRoot, Text, useAnimationFrame } from 'src/terminal/ink.js'
import { type Clock, ClockContext } from 'src/terminal/ink/components/ClockContext.js'

/** A clock that ticks when told to. */
function handClock(): { clock: Clock; tick: (at: number) => void } {
  const listeners = new Set<() => void>()
  let time = 0
  return {
    clock: {
      subscribe(listener) {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
      now: () => time,
      setTickInterval() {},
    },
    tick(at) {
      time = at
      for (const listener of listeners) listener()
    },
  }
}

/** The clock times each animation drew at, with animation `i` mounted at tick `i`. */
async function drawnAt(intervals: number[], tickMs: number, untilMs: number): Promise<number[][]> {
  const { clock, tick } = handClock()
  const drawn = intervals.map(() => [] as number[])
  function Animation({ index }: { index: number }): React.ReactNode {
    const [ref, time] = useAnimationFrame(intervals[index]!)
    if (drawn[index]!.at(-1) !== time) drawn[index]!.push(time)
    return (
      <Box ref={ref}>
        <Text>{time}</Text>
      </Box>
    )
  }
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  stdout.resume()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  const root = await createRoot({ stdout: stdout as never, stdin: stdin as never, patchConsole: false })
  for (let at = 0; at <= untilMs; at += tickMs) {
    tick(at)
    root.render(
      <ClockContext.Provider value={clock}>
        {intervals.slice(0, at / tickMs + 1).map((_, index) => (
          <Animation key={index} index={index} />
        ))}
      </ClockContext.Provider>,
    )
    await Bun.sleep(1)
  }
  root.unmount()
  return drawn
}

describe('useAnimationFrame', () => {
  test('animations of one interval draw in the same ticks, whenever they mounted', async () => {
    const [first, second, third] = await drawnAt([48, 48, 48], 16, 480)
    const together = (times: number[]) => times.filter(at => at > 32)
    expect(together(first!)).toEqual([48, 96, 144, 192, 240, 288, 336, 384, 432, 480])
    expect(together(second!)).toEqual(together(first!))
    expect(together(third!)).toEqual(together(first!))
  })

  test('0 draws at every tick', async () => {
    const [every] = await drawnAt([0], 16, 80)
    expect(every).toEqual([0, 16, 32, 48, 64, 80])
  })
})
