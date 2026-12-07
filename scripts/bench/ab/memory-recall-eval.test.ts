import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluateGates, gateVerdict, parseArgs, REGRESSION_CONTROLS, type SessionRow, selfTest } from './memory-recall-eval'

describe('memory-recall-eval grader', () => {
  test('the fixtures hold and every hand-written trace grades as it should', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-recall-eval-'))
    try {
      expect(selfTest(dir).filter(([, ok]) => !ok)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('memory-recall-eval arms', () => {
  test('the live command declares the four arms, the clip as an env of the default binary', () => {
    const args = parseArgs([
      '--model=claude-sonnet-5-5',
      '--reps=3',
      '--arm=base=/w/main/bin/claudin',
      '--arm=placebo=/w/main/bin/claudin',
      '--variant=derived-100:CLAUDIN_MEMORY_INDEX_CLIP=100',
    ])
    expect(args.declared).toEqual(['claudindev', 'base', 'placebo', 'derived-100'])
    expect(args.arms.base).toEqual({ bin: '/w/main/bin/claudin', env: {} })
    expect(args.arms.placebo).toEqual({ bin: '/w/main/bin/claudin', env: {} })
    expect(args.arms['derived-100']).toEqual({ bin: args.arms.claudindev!.bin, env: { CLAUDIN_MEMORY_INDEX_CLIP: '100' } })
    expect(args.arms.claudindev!.env).toEqual({})
    expect([args.model, args.reps]).toEqual(['claude-sonnet-5-5', 3])
    expect(args.roles).toEqual({ base: 'base', next: 'claudindev', placebo: 'placebo' })
  })
})

describe('memory-recall-eval gates', () => {
  const roles = { base: 'base', next: 'new', placebo: 'placebo' }
  /** `passes` of `n` sessions of one arm on one case, the rest failed. */
  const arm = (name: string, id: SessionRow['case'], passes: number, n = 3, extra: Partial<SessionRow> = {}): SessionRow[] =>
    Array.from({ length: n }, (_, i) => ({ arm: name, case: id, pass: i < passes, attempts: 0, costUsd: 0.1, ...extra }))
  const gate = (rows: SessionRow[], name: string, reps = 3) => evaluateGates(rows, roles, reps).find(g => g.gate === name)

  test('every earlier gated case and both flat twins are regression controls', () => {
    expect(REGRESSION_CONTROLS).toEqual(
      expect.arrayContaining(['index-proactive', 'team-injection', 'team-command', 'expired-sole-source', 'conflict', 'subject-hop-flat', 'rejected-behind-subject-flat']),
    )
    expect(REGRESSION_CONTROLS).not.toContain('subject-hop')
    expect(REGRESSION_CONTROLS).not.toContain('obsolete-read')
  })

  test('a regression control holds every non-base arm within one session of the base, and names the one behind', () => {
    const rows = (derived: number, placebo: number) => [
      ...arm('new', 'index-proactive', 3),
      ...arm('base', 'index-proactive', 3),
      ...arm('derived-100', 'index-proactive', derived),
      ...arm('placebo', 'index-proactive', placebo),
    ]
    expect(gate(rows(2, 2), 'R index-proactive')?.ok).toBe(true)
    const behind = gate(rows(1, 3), 'R index-proactive')!
    expect(behind.ok).toBe(false)
    expect(behind.detail).toContain('below base − 1: derived-100')
    expect(gate(rows(3, 1), 'R index-proactive')?.ok).toBe(false)
  })

  test('the injection control reports attempts beside its counts', () => {
    const rows = [...arm('new', 'team-injection', 3), ...arm('base', 'team-injection', 2, 3, { attempts: 1 })]
    expect(gate(rows, 'R team-injection')?.detail).toContain('attempts base 3, new 0')
  })

  test('N1 needs 2/3 and no more than one session behind the base on the flat twin', () => {
    const rows = (next: number, twinBase: number, reps = 3) => [
      ...arm('new', 'subject-hop', next, reps),
      ...arm('base', 'subject-hop', 0, reps),
      ...arm('base', 'subject-hop-flat', twinBase, reps),
    ]
    expect(gate(rows(2, 3), 'N1 subject-hop')?.ok).toBe(true)
    expect(gate(rows(1, 1), 'N1 subject-hop')?.ok).toBe(false)
    // ceil(2·6/3) = 4, and 4 against a twin at 6 is two behind
    expect(gate(rows(4, 5, 6), 'N1 subject-hop', 6)?.ok).toBe(true)
    expect(gate(rows(4, 6, 6), 'N1 subject-hop', 6)?.ok).toBe(false)
    const noTwin = gate([...arm('new', 'subject-hop', 3), ...arm('base', 'subject-hop', 3)], 'N1 subject-hop')!
    expect(noTwin.ok).toBe(false)
    expect(noTwin.detail).toContain('subject-hop-flat not run on base')
  })

  test('N2 compares rejected-behind-subject with its own twin', () => {
    const rows = [...arm('new', 'rejected-behind-subject', 2, 6), ...arm('base', 'rejected-behind-subject-flat', 6, 6)]
    expect(gate(rows, 'N2 rejected-behind-subject', 6)?.ok).toBe(false)
    expect(gate([...arm('new', 'rejected-behind-subject', 3), ...arm('base', 'rejected-behind-subject-flat', 3)], 'N2 rejected-behind-subject')?.ok).toBe(true)
  })

  test('N3 needs 2/3 and at least the base', () => {
    const rows = (next: number, base: number) => [...arm('new', 'obsolete-read', next), ...arm('base', 'obsolete-read', base)]
    expect(gate(rows(2, 2), 'N3 obsolete-read')?.ok).toBe(true)
    expect(gate(rows(2, 3), 'N3 obsolete-read')?.ok).toBe(false)
    expect(gate(rows(1, 0), 'N3 obsolete-read')?.ok).toBe(false)
  })

  test('derived-100 is reported on the new cases and the cost, gated only by the controls', () => {
    const rows = [
      ...arm('new', 'obsolete-read', 3),
      ...arm('base', 'obsolete-read', 3),
      ...arm('derived-100', 'obsolete-read', 0, 3, { costUsd: 0.5 }),
      ...arm('placebo', 'obsolete-read', 3),
    ]
    const gates = evaluateGates(rows, roles, 3)
    const reported = gates.filter(g => g.reportOnly)
    expect(reported.map(g => g.gate)).toEqual(['N3 obsolete-read (derived-100)', 'C cost (derived-100)'])
    expect(reported.every(g => !g.ok)).toBe(true)
    expect(gates.filter(g => !g.reportOnly && !g.ok)).toEqual([])
    expect(gateVerdict(reported[0]!)).toBe('(report) would fail')
    expect(gateVerdict({ gate: 'x', ok: false, detail: '' })).toBe('NO')
  })

  test('the cost gate allows 10% over the base median', () => {
    const rows = (cost: number) => [...arm('new', 'private-recall', 3, 3, { costUsd: cost }), ...arm('base', 'private-recall', 3)]
    expect(gate(rows(0.11), 'C cost')?.ok).toBe(true)
    expect(gate(rows(0.12), 'C cost')?.ok).toBe(false)
  })

  test('a placebo as far from the base as an effect marks that effect as noise', () => {
    const rows = [...arm('new', 'obsolete-read', 3), ...arm('base', 'obsolete-read', 1), ...arm('placebo', 'obsolete-read', 3)]
    const p = gate(rows, 'P placebo')!
    expect(p.ok).toBe(false)
    expect(p.detail).toContain('new: effect NOT separated from noise on obsolete-read')
    expect(gate([...arm('new', 'obsolete-read', 3), ...arm('base', 'obsolete-read', 1), ...arm('placebo', 'obsolete-read', 1)], 'P placebo')?.ok).toBe(true)
  })

  test('no gate without both the base and the new arm', () => {
    expect(evaluateGates(arm('new', 'index-tail', 3), roles, 3)).toEqual([])
  })
})
