// useOnQuery is a React hook over the whole query loop, which no unit test can
// drive; the decisions live in cancelledTurn.ts and are tested there. What is
// pinned here, on the source, is that the hook asks them at the right points:
// a turn cancelled with Esc goes on yielding (the aborted tool_result, the
// interrupt marker) after onCancel has freed the guard, and the next prompt
// must land after those messages, not in front of them (660bb320,
// 2026-11-09: 138k rewritten, 7 thinking blocks dropped).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, 'useOnQuery.ts'), 'utf8')

function body(start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from, `${start} not found`).toBeGreaterThanOrEqual(0)
  const to = source.indexOf(end, from + start.length)
  expect(to, `${end} not found after ${start}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

describe('useOnQuery — a cancelled turn settles before the next prompt lands', () => {
  const onQuery = body('const onQuery = useCallback(', '}, [onQueryImpl,')
  const onQueryImpl = body('const onQueryImpl = useCallback(', 'const onQuery = useCallback(')

  test('the turn registers itself as soon as it owns the guard', () => {
    const start = onQuery.indexOf('queryGuard.tryStart()')
    const begin = onQuery.indexOf('cancelledTurns.begin(thisGeneration)')
    expect(start).toBeGreaterThanOrEqual(0)
    expect(begin).toBeGreaterThan(start)
  })

  test('it waits for an older cancelled turn before appending the new messages', () => {
    const settle = onQuery.indexOf('await cancelledTurns.settle(thisGeneration)')
    const append = onQuery.indexOf('setMessages(oldMessages => [...oldMessages, ...newMessages])')
    expect(settle).toBeGreaterThanOrEqual(0)
    expect(append).toBeGreaterThan(settle)
  })

  test('the turn ends first thing in finally, whatever else it skips', () => {
    expect(onQuery).toMatch(/\} finally \{\s*(\/\/[^\n]*\n\s*)*cancelledTurns\.end\(thisGeneration\)/)
  })

  test('the query loop drops what an abandoned turn yields, and ends the turn once drained', () => {
    expect(onQueryImpl).toMatch(
      /if \(cancelledTurns\.isAbandoned\(generation\)\) continue;?\s*onQueryEvent\(event\)/,
    )
    const loopEnd = onQueryImpl.indexOf('onQueryEvent(event)')
    expect(onQueryImpl.indexOf('cancelledTurns.end(generation)')).toBeGreaterThan(loopEnd)
  })

  test('onQuery hands its generation to the loop', () => {
    expect(onQuery).toMatch(/await onQueryImpl\([^)]*thisGeneration\)/)
  })
})

// The refresh itself is tested in src/mcp/listTtlRefresh.test.ts; what is
// pinned here is that a querying turn waits for it before the turn's tools
// are read from the store, so a changed list goes out with that request.
describe('useOnQuery — MCP lists past their TTL are read before the turn takes its tools', () => {
  const onQueryImpl = body('const onQueryImpl = useCallback(', 'const onQuery = useCallback(')

  test('after the no-query return, awaited, before getToolUseContext', () => {
    const gate = onQueryImpl.indexOf('if (!shouldQuery) {')
    const refresh = onQueryImpl.indexOf('await refreshExpiredMcpLists(')
    const context = onQueryImpl.indexOf('const toolUseContext = getToolUseContext(')
    expect(gate).toBeGreaterThanOrEqual(0)
    expect(refresh).toBeGreaterThan(gate)
    expect(context).toBeGreaterThan(refresh)
  })

  test('it writes the store only when the mcp slice changed', () => {
    expect(onQueryImpl).toMatch(/return mcp === prev\.mcp \? prev : \{ \.\.\.prev, mcp \}/)
  })
})

// The hand-over itself is turnHandoff.ts, tested there. What is pinned here is
// that the hook lets a session switch take its running turn to a background
// task: from then on what the turn yields is the task's, its end is not the
// session in front's, and the foreground is free at once (2026-12-10: the
// switch used to abort the turn, killing the tool it was running).
describe('useOnQuery — a turn handed to a background task', () => {
  const onQuery = body('const onQuery = useCallback(', '}, [onQueryImpl,')
  const onQueryImpl = body('const onQueryImpl = useCallback(', 'const onQuery = useCallback(')

  test('the turn offers itself as soon as it owns the guard', () => {
    const start = onQuery.indexOf('queryGuard.tryStart()')
    const begin = onQuery.indexOf('foregroundTurn.begin(thisGeneration, abortController,')
    expect(start).toBeGreaterThanOrEqual(0)
    expect(begin).toBeGreaterThan(start)
    expect(onQuery.indexOf('await cancelledTurns.settle(thisGeneration)')).toBeGreaterThan(begin)
  })

  test('handing it over frees the foreground the way Esc does', () => {
    const release = body('foregroundTurn.begin(thisGeneration, abortController,', '});')
    for (const step of [
      'queryGuard.forceEnd()',
      'markTurnEnd()',
      'resetLoadingState()',
      'setAbortController(null)',
      'cancelledTurns.end(thisGeneration)',
    ]) {
      expect(release).toContain(step)
    }
  })

  test('what it yields after the hand-over goes to the task, ahead of every other check', () => {
    expect(onQueryImpl).toMatch(
      /const handedOff = foregroundTurn\.sinkFor\(generation\);?\s*if \(handedOff\) \{\s*handedOff\.push\(event\);?\s*continue;?\s*\}/,
    )
    expect(onQueryImpl.indexOf('foregroundTurn.sinkFor(generation)')).toBeLessThan(
      onQueryImpl.indexOf('cancelledTurns.isAbandoned(generation)'),
    )
  })

  test('its end is the task\'s: nothing after the loop runs for the session in front', () => {
    const loopEnd = onQueryImpl.indexOf('onQueryEvent(event)')
    const skip = onQueryImpl.indexOf('if (foregroundTurn.sinkFor(generation)) return', loopEnd)
    expect(skip).toBeGreaterThan(loopEnd)
    for (const after of ['settleTurnMessages(', 'resetLoadingState()', 'await onTurnComplete?.(']) {
      expect(onQueryImpl.indexOf(after, loopEnd)).toBeGreaterThan(skip)
    }
  })

  test('once handed over, its tools stop drawing in the session in front', () => {
    // A long Bash re-set its Ctrl+B hint there every second after the switch.
    const context = onQueryImpl.indexOf('const toolUseContext = getToolUseContext(')
    const mute = onQueryImpl.indexOf('toolUseContext.setToolJSX = args => {', context)
    expect(mute).toBeGreaterThan(context)
    expect(onQueryImpl.indexOf('for await (const event of query(')).toBeGreaterThan(mute)
    expect(onQueryImpl.slice(mute)).toMatch(
      /toolUseContext\.setToolJSX = args => \{\s*if \(!foregroundTurn\.sinkFor\(generation\)\) drawInFront\(args\);?\s*\};?/,
    )
  })

  test('it ends in finally, and a failure after the hand-over is the task\'s, not thrown here', () => {
    expect(onQuery).toMatch(/\} catch \(error\) \{\s*(\/\/[^\n]*\n\s*)*if \(!foregroundTurn\.end\(thisGeneration, error\)\) throw error;?\s*\} finally \{/)
    const fin = onQuery.indexOf('} finally {')
    expect(onQuery.indexOf('foregroundTurn.end(thisGeneration);', fin)).toBeGreaterThan(fin)
  })
})

// The counters' side is cacheStatsTracker.test.ts. Esc frees the guard, so the
// end-of-turn block is skipped and the start of the next turn is what finds
// the causes of the cancelled one; an abort that does reach it prints no line.
describe('useOnQuery — the causes of a turn with no [Cache:] line wait for the next one', () => {
  const onQuery = body('const onQuery = useCallback(', '}, [onQueryImpl,')

  test('a turn starts without dropping them, and only a printed line does', () => {
    const start = onQuery.indexOf('startCurrentTurn();')
    const line = onQuery.indexOf('formatCacheMetricsCompact(')
    const end = onQuery.indexOf('if (abortController.signal.aborted) resetCurrentTurnCounters();else resetCurrentTurn();')
    expect(start).toBeGreaterThanOrEqual(0)
    expect(line).toBeGreaterThan(start)
    expect(end).toBeGreaterThan(line)
    expect(onQuery.match(/resetCurrentTurn\(/g)).toHaveLength(1)
  })
})

// A compaction in the middle of a turn clears the memos the prompt is
// rendered from; the loop renders it again through the callback the REPL
// hands it, and that callback must be the turn's own render — or the next
// turn sends another prompt and re-writes the prefix (64b47fe7, 12-13: 331k).
// The loop side is midTurnPrefix.invariant.test.ts.
describe('useOnQuery — the loop can render the turn\'s prompt again', () => {
  const onQueryImpl = body('const onQueryImpl = useCallback(', 'const onQuery = useCallback(')

  test('the turn renders its prompt with the REPL assembly, and hands that to query()', () => {
    // What the render assembles is src/agent/promptInputs.test.ts.
    const render = body('const renderPromptInputs = () =>', 'queryCheckpoint(\'query_context_loading_end\')')
    for (const piece of [
      'renderReplPromptInputs({',
      'tools: freshTools,',
      'mcpClients: freshMcpClients,',
      'mainThreadAgentDefinition,',
      'customSystemPrompt,',
      'appendSystemPrompt',
    ]) {
      expect(render).toContain(piece)
    }
    expect(render).toContain('renderPromptInputs()]);')
    const call = onQueryImpl.slice(onQueryImpl.indexOf('for await (const event of query('))
    expect(call.slice(0, call.indexOf('})) {'))).toContain('renderPromptInputs,')
  })
})
