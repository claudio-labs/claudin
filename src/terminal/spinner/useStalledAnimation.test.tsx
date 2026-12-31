import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { createTestStreams } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { createRoot, Text } from 'src/terminal/ink.js'
import { useStalledAnimation } from 'src/terminal/spinner/useStalledAnimation.js'

/** The intensity at the end of `ms` with no tokens, one render per `tick`. */
async function intensityAfter(ms: number, tick: number): Promise<number> {
  let intensity = 0
  function Probe({ time }: { time: number }): React.ReactNode {
    intensity = useStalledAnimation(time, 0).stalledIntensity
    return <Text>{String(intensity)}</Text>
  }
  const { stdout, stdin } = createTestStreams()
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  for (let time = 0; time <= ms; time += tick) root.render(<Probe time={time} />)
  root.unmount()
  return intensity
}

describe('useStalledAnimation', () => {
  test('turns red as fast at the spinner’s cadence as at every clock tick', async () => {
    const everyTick = await intensityAfter(4320, 16)
    const everyThird = await intensityAfter(4320, 48)
    expect(everyTick).toBeGreaterThan(0.4)
    expect(Math.abs(everyTick - everyThird)).toBeLessThan(0.02)
  })

  test('stays calm for three seconds', async () => {
    expect(await intensityAfter(3000, 48)).toBe(0)
  })
})
