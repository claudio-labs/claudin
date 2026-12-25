import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { isEphemeralToolProgress } from 'src/sessions/pure/typeGuards.js'
import type { WaitProgress } from 'src/shared/types/tools.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'waitfor-progress-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const ctx = {
  abortController: new AbortController(),
  getAppState: () => ({}),
  setAppState: () => {},
  options: {},
} as unknown as ToolUseContext

/** Prints a line that counts the polls. */
function counting(name: string): string {
  const file = join(dir, name)
  return `n=$(cat ${file} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${file}; echo "poll $n"`
}

async function ticksOf(command: string, until: string, interval_s: number): Promise<WaitProgress[]> {
  const ticks: WaitProgress[] = []
  await WaitForTool.call(
    { command, until, interval_s, timeout_s: 20, description: 'd' },
    ctx,
    undefined,
    undefined,
    progress => ticks.push(progress.data),
  )
  return ticks
}

describe('what a wait reports while it polls', () => {
  // Twelve polls 0.3 s apart take 3.3 s at least, so two ticks fit before the
  // match on any machine; a slower one only ticks more.
  test('the last line it read, once a second however often it polls', async () => {
    const [began, ...ticks] = await ticksOf(counting('fast'), 'poll 12$', 0.3)
    expect(began).toEqual({ type: 'wait_progress', elapsedTimeSeconds: 0, lastLine: undefined })
    expect(ticks.length).toBeGreaterThanOrEqual(2)
    // Never two in the same second.
    const seconds = ticks.map(tick => tick.elapsedTimeSeconds)
    expect(seconds).toEqual([...new Set(seconds)])
    for (const tick of ticks) expect(tick.lastLine).toMatch(/^poll \d+$/)
  }, 60_000)

  test('the poll that matches is the result, not a tick', async () => {
    expect((await ticksOf('echo ready', 'ready', 0.2)).map(tick => tick.lastLine)).toEqual([undefined])
  })

  test('its ticks replace each other instead of piling up, as a Git watch’s do', () => {
    expect(isEphemeralToolProgress('wait_progress')).toBe(true)
    expect(isEphemeralToolProgress('git_progress')).toBe(true)
  })
})
