import { describe, expect, test } from 'bun:test'

import { readSession, selectCases, toolUsesOf, transcriptCost } from './refactor-cases-ab'

// `--cases=real,fixture-split` ran the split alone: the selector took a
// group name only when it stood by itself.
describe('selectCases', () => {
  test('groups and ids mix, in the runner order', () => {
    expect(selectCases('real,fixture-split').map(c => c.id)).toEqual(['rust-persistence', 'ts-split', 'ts-rename', 'fixture-split'])
    expect(selectCases('fixture').map(c => c.id)).toEqual(['fixture-move', 'fixture-rename', 'fixture-split'])
    expect(selectCases('ts-rename').map(c => c.id)).toEqual(['ts-rename'])
  })
})

function transcript(...entries: Array<{ use?: [string, string, Record<string, unknown>]; result?: [string, string, boolean?] }>): string {
  return entries
    .map(entry =>
      entry.use
        ? JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: entry.use[1], name: entry.use[0], input: entry.use[2] }] } })
        : JSON.stringify({
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: entry.result![0], content: entry.result![1], is_error: entry.result![2] ?? false }] },
          }),
    )
    .join('\n')
}

describe('toolUsesOf', () => {
  test('pairs each use with its result, once per id', () => {
    const uses = toolUsesOf(
      transcript(
        { use: ['Bash', 't1', { command: 'ls' }] },
        { use: ['Bash', 't1', { command: 'ls' }] },
        { result: ['t1', 'a.ts'] },
      ),
    )
    expect(uses).toEqual([{ name: 'Bash', id: 't1', input: { command: 'ls' }, isError: false, result: 'a.ts' }])
  })
})

// A session killed at its timeout prints no `result` event: its cost comes
// from the transcript, one message once, at its largest output.
describe('transcriptCost', () => {
  test('each message counts once, at its last usage, priced for the model', () => {
    const line = (id: string, out: number) =>
      JSON.stringify({
        type: 'assistant',
        message: { id, usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 } },
      })
    // Sonnet 5.5: $0.20 per MTok read, $10 per MTok out, $2 per MTok in.
    const cost = transcriptCost([line('m1', 5), line('m1', 100_000), line('m2', 0)].join('\n'), 'claude-sonnet-5-5')
    expect(cost).toBeCloseTo(0.2 * 2 + 10 * 0.1 + (2 * 20) / 1e6, 6)
  })
})

describe('readSession', () => {
  test('a Refactor called straight from its call form', () => {
    const reading = readSession(
      toolUsesOf(
        transcript(
          { use: ['Refactor', 'r1', { operation: 'move', from: 'a.ts', to: 'b.ts', mode: 'preview' }] },
          { result: ['r1', 'preview'] },
          { use: ['Refactor', 'r2', { operation: 'move', from: 'a.ts', to: 'b.ts' }] },
          { result: ['r2', 'boom', true] },
        ),
      ),
    )
    expect(reading).toMatchObject({
      refactorCalls: 2,
      refactorErrors: 1,
      operations: ['move(preview)', 'move'],
      reachedBy: 'direct',
      errors: ['boom'],
    })
  })

  test('loaded by ToolSearch, or reached after a move note', () => {
    const loaded = readSession(
      toolUsesOf(
        transcript(
          { use: ['ToolSearch', 's1', { query: 'select:Refactor' }] },
          { use: ['Refactor', 'r1', { operation: 'rename', symbol: 'a', to: 'b' }] },
        ),
      ),
    )
    expect(loaded.reachedBy).toBe('toolsearch')
    const noted = readSession(
      toolUsesOf(
        transcript(
          { use: ['Bash', 'b1', { command: 'git mv a.ts b.ts' }] },
          { result: ['b1', '<system-reminder>`git mv` leaves 2 files… Refactor moves it and rewrites them in one call: …'] },
          { use: ['Refactor', 'r1', { operation: 'move', from: 'a.ts', to: 'b.ts' }] },
        ),
      ),
    )
    expect(noted).toMatchObject({ reachedBy: 'after-note', shellMoves: 1, notes: 1 })
  })

  test('the moves made around it: shell mv, git mv in the Git tool, a Patch that moves or deletes', () => {
    const reading = readSession(
      toolUsesOf(
        transcript(
          { use: ['Bash', 'b1', { command: 'mkdir -p x && mv a.ts x/' }] },
          { use: ['Git', 'g1', { commands: ['git mv b.ts c.ts'] }] },
          { use: ['Patch', 'p1', { patchText: '*** Begin Patch\n*** Delete File: d.ts\n*** End Patch' }] },
          { use: ['Bash', 'b2', { command: 'grep -rn mv src' }] },
        ),
      ),
    )
    expect(reading).toMatchObject({ refactorCalls: 0, reachedBy: 'none', shellMoves: 2, patchMoves: 1 })
  })
})
