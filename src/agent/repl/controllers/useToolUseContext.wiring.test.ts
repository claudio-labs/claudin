// useToolUseContext is a React hook no unit test can drive; the hand-over
// itself lives in turnHandoff.ts and LocalMainSessionTask.ts and is tested
// there. What is pinned here, on the source, is that keeping a turn running
// (B in /resume, "keep it running" in /new) hands that turn over. It used to
// abort the turn and start a new query from the messages so far: the abort
// killed the tool the turn was running, the new query sent "[Tool result
// missing due to internal error]" in its place, and a `sleep 45` kept running
// finished 7 s after the switch (2026-12-10).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, 'useToolUseContext.ts'), 'utf8')

function body(start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from, `${start} not found`).toBeGreaterThanOrEqual(0)
  const to = source.indexOf(end, from + start.length)
  expect(to, `${end} not found after ${start}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

describe('useToolUseContext — keeping a turn running hands it over', () => {
  const handOver = body('const handleBackgroundQuery = useCallback(', 'backgroundTurnRef.current = handleBackgroundQuery')

  test('the running turn is not aborted', () => {
    expect(handOver).not.toMatch(/\.abort\(/)
  })

  test('it goes to a main-session task, controller and all', () => {
    expect(handOver).toMatch(/foregroundTurn\.handOff\(\s*abortController\s*=>\s*adoptMainSessionTurn\(\{/)
    expect(handOver).toMatch(/messages: messagesRef\.current,\s*abortController,/)
  })

  test('no second query starts from the messages so far', () => {
    expect(handOver).not.toContain('startBackgroundSession(')
    expect(handOver).not.toContain('getToolUseContext(')
  })
})
