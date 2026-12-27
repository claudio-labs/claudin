import { describe, expect, test } from 'bun:test'
import { gateOf, refusalOf, type Row } from './edit-until-ab.ts'

const row = (arm: Row['arm'], run: number, extra: Partial<Row> = {}): Row => ({
  arm,
  run,
  usd: 0.2,
  requests: 8,
  blocksByUntil: arm === 'until' ? 4 : 0,
  untilErrors: 0,
  failures: [],
  tools: {},
  ...extra,
})

const passes = (rows: Row[]): boolean[] => gateOf(rows).map(([, ok]) => ok)

describe('the gate', () => {
  test('passes an arm that uses it, is green and costs the same', () => {
    expect(passes([row('placebo', 1), row('until', 1), row('until', 2, { blocksByUntil: 0 })])).toEqual([true, true, true])
  })

  test('fails under half of the blocks', () => {
    expect(passes([row('placebo', 1), row('until', 1, { blocksByUntil: 2 }), row('until', 2, { blocksByUntil: 1 })])).toEqual([false, true, true])
  })

  test('one red session fails it, whatever the others did; a red base does not', () => {
    expect(passes([row('placebo', 1), row('until', 1), row('until', 2, { failures: ['tests fail'] })])).toEqual([true, false, true])
    expect(passes([row('placebo', 1, { failures: ['tests fail'] }), row('until', 1)])).toEqual([true, true, true])
  })

  test('the median cost decides, against the placebo and not the base', () => {
    const rows = [row('base', 1, { usd: 0.1 }), row('placebo', 1, { usd: 0.3 }), row('until', 1, { usd: 0.25 }), row('until', 2, { usd: 0.26 }), row('until', 3, { usd: 9 })]
    expect(passes(rows)).toEqual([true, true, true])
    expect(passes(rows.map(r => (r.arm === 'placebo' ? { ...r, usd: 0.255 } : r)))).toEqual([true, true, false])
  })

  test('an empty run passes nothing', () => {
    expect(passes([])).toEqual([false, false, false])
  })
})

test('a session the API refuses is no result', () => {
  const line = (text: string, extra = {}): string => JSON.stringify({ type: 'assistant', ...extra, message: { content: [{ type: 'text', text }] } })
  expect(refusalOf(line('done'))).toBeUndefined()
  expect(refusalOf([line('reading'), line('401 revoked', { isApiErrorMessage: true }), ''].join('\n'))).toBe('401 revoked')
})
