// B4 of the 2026-11-29..12-01 census: a WaitFor whose poll command could never
// succeed — a `gh … --jq` filter with a jq compile error — polled 49 times
// over 25 minutes to its timeout, and the status never said the poll exited
// non-zero. The fix reports the last exit code and ends the wait as `failing`
// once the same permanent error repeats. Timeouts here are tiny so the red run
// stays fast.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

function makeContext(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({}),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

async function waitFor(input: Record<string, unknown>) {
  const { data } = await WaitForTool.call(input as never, makeContext())
  const block = WaitForTool.mapToolResultToToolResultBlockParam(data, 'toolu_census1201')
  return { data: data as typeof data & { exitCode?: number }, text: String(block.content) }
}

// What jq prints for a filter it cannot compile, and its exit status.
const JQ_COMPILE_ERROR =
  "printf '%s\\n' 'jq: error: syntax error, unexpected INVALID_CHARACTER (Unix shell quoting issues?) at <top-level>, line 1:' '.jobs[] | select(.status != \"completed\") | .name' 'jq: 1 compile error' >&2; exit 3"

describe('B4 WaitFor and a poll that can never succeed', () => {
  test('census 12-01 B4: a poll failing with the same jq compile error ends as `failing` within a few polls', async () => {
    const { data } = await waitFor({
      command: JQ_COMPILE_ERROR,
      until: '^completed',
      interval_s: 0.2,
      // The three polls that end it took 2.4 s on a CI runner.
      timeout_s: 6,
      description: 'CI run to finish',
    })
    expect(data.reason as string).toBe('failing')
    expect(data.polls).toBeLessThanOrEqual(4)
  }, 15_000)

  test('census 12-01 B4: the status names the exit code of the last poll', async () => {
    const { data, text } = await waitFor({
      command: JQ_COMPILE_ERROR,
      until: '^completed',
      interval_s: 0.2,
      timeout_s: 2,
      description: 'CI run to finish',
    })
    expect(text).toMatch(/exited 3\b/)
    // The renderer only sees what outputSchema declares (typescript-patterns.md).
    expect((WaitForTool.outputSchema!.parse(data) as { exitCode?: number }).exitCode).toBe(3)
  }, 15_000)

  test('B4 control: a connection refused keeps polling past three — the server may come up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'waitfor-refused-'))
    try {
      const { data } = await waitFor({
        // Refused three times, which ends a permanent failure, then up. Counted
        // by the command: how many polls fit in a budget depends on the runner.
        command: `echo x >> '${dir}/polls'; [ $(wc -l < '${dir}/polls') -gt 3 ] && echo ok && exit 0; echo 'curl: (7) Failed to connect to localhost port 8080 after 0 ms: Couldn'\\''t connect to server' >&2; exit 7`,
        until: '^ok',
        interval_s: 0.2,
        timeout_s: 20,
        description: 'server to come up',
      })
      expect(data.reason).toBe('match')
      expect(data.polls).toBe(4)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('B4 control: a poll that matches ends at once with reason match', async () => {
    const { data } = await waitFor({ command: 'echo completed', until: '^completed', interval_s: 0.2, timeout_s: 3, description: 'd' })
    expect(data.reason).toBe('match')
    expect(data.polls).toBe(1)
  }, 15_000)
})
