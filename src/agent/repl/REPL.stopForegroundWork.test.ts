/**
 * What a session switch stops in the session being left, pinned on REPL.tsx's
 * source: the component pulls in the whole REPL, and which agents count as the
 * session's own is decided in sessionPresence.ts, tested there.
 *
 * A turn kept running from a session left earlier (B in /resume) is a
 * main-session task, and it is that session's. Until 2026-12-10 the switch
 * killed every running agent, so a later switch with Enter stopped those
 * turns too.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const source = readFileSync(join(import.meta.dir, 'REPL.tsx'), 'utf8')

describe('REPL — a session switch stops the work of the session it leaves', () => {
  const start = source.indexOf('stopForegroundWorkRef.current = (keepRunning = false) => {')
  const stop = source.slice(start, source.indexOf('clearCommandQueue();', start))

  test('the stop is still where it was', () => {
    expect(start).toBeGreaterThan(0)
    expect(stop).toContain('if (!keepRunning) {')
  })

  test("it stops the session's own agents, not every running one", () => {
    expect(stop).toContain('runningSessionAgentIds(')
    expect(stop).not.toContain('killAllRunningAgentTasks(')
  })
})
