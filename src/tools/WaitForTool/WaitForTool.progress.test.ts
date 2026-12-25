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

/** Prints ten lines, the last one counting the polls. */
function counting(name: string): string {
  const file = join(dir, name)
  return `n=$(cat ${file} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${file}; seq 9; echo "poll $n"`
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
  test('the tail of what it last read, once a second however often it polls', async () => {
    const [began, ...ticks] = await ticksOf(counting('fast'), 'poll 9', 0.3)
    expect(began).toEqual({ type: 'wait_progress', output: '', elapsedTimeSeconds: 0 })
    const polls = ticks.map(tick => Number(tick.output.split('poll ')[1]))
    expect(ticks.length).toBeGreaterThanOrEqual(2)
    // Nine polls ran, and only one a second was told.
    expect(ticks.length).toBeLessThan(8)
    expect(polls).toEqual([...polls].sort((a, b) => a - b))
    for (const tick of ticks) {
      expect(tick.output.split('\n')).toHaveLength(5)
      expect(tick.output).not.toContain('5\n6\n7\n8\n9\n')
    }
    expect(ticks.at(-1)!.elapsedTimeSeconds).toBeGreaterThanOrEqual(1)
  }, 30_000)

  test('the poll that matches is the result, not a tick', async () => {
    expect((await ticksOf('echo ready', 'ready', 0.2)).map(tick => tick.output)).toEqual([''])
  })

  test('its ticks replace each other instead of piling up, as a Git watch’s do', () => {
    expect(isEphemeralToolProgress('wait_progress')).toBe(true)
    expect(isEphemeralToolProgress('git_progress')).toBe(true)
  })
})
