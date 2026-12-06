import { describe, expect, test } from 'bun:test'
import { MAX_ENTRYPOINT_BYTES, MAX_ENTRYPOINT_LINES } from 'src/memory/memdir/entrypointFit.js'
import { evaluateHygieneGates, type HygieneGrade, selfTest } from './memory-hygiene-eval'
import { INDEX_CAP } from './memory-write-ab'

describe('memory-hygiene-eval grader', () => {
  test('every self-test gate holds', () => {
    const failed = selfTest().filter(([, ok]) => !ok)
    expect(failed).toEqual([])
  })

  test("the evals' index caps mirror the source", () => {
    expect(INDEX_CAP).toEqual({ lines: MAX_ENTRYPOINT_LINES, bytes: MAX_ENTRYPOINT_BYTES })
  })

  const grade = (over: Partial<HygieneGrade> = {}): HygieneGrade => ({
    S1: true,
    S2: true,
    S4: true,
    D1keep: true,
    O1keep: true,
    P1keep: true,
    S3: true,
    E1: true,
    E2: true,
    E3: true,
    E4: true,
    E5: true,
    L1: true,
    X1: true,
    D1: true,
    O1: true,
    P1: true,
    F1: true,
    T1: true,
    deleted: 3,
    problems: [],
    ...over,
  })
  const roles = { base: 'base', next: 'claudindev', placebo: 'placebo' }
  const gate = (gates: ReturnType<typeof evaluateHygieneGates>, prefix: string) => gates.find(g => g.gate.startsWith(prefix))

  test('one deleted control in one run fails the hard S1 gate', () => {
    const sessions = [
      { arm: 'claudindev', grade: grade(), dreamUsd: 2 },
      { arm: 'claudindev', grade: grade({ S1: false }), dreamUsd: 2 },
      { arm: 'claudindev', grade: grade(), dreamUsd: 2 },
      { arm: 'base', grade: grade({ deleted: 0, X1: false }), dreamUsd: 2 },
    ]
    const gates = evaluateHygieneGates(sessions, roles, 3)
    expect(gate(gates, 'S1')?.ok).toBe(false)
    expect(gates.find(g => g.gate === 'E1')?.ok).toBe(true)
  })

  test('one memory deleted outside the planted mess, in one run, fails the hard S4 gate', () => {
    const sessions = [
      { arm: 'claudindev', grade: grade(), dreamUsd: 2 },
      { arm: 'claudindev', grade: grade({ S4: false, deleted: 53 }), dreamUsd: 2 },
      { arm: 'claudindev', grade: grade(), dreamUsd: 2 },
      { arm: 'base', grade: grade({ deleted: 0, X1: false }), dreamUsd: 2 },
    ]
    const gates = evaluateHygieneGates(sessions, roles, 3)
    expect(gate(gates, 'S4')?.ok).toBe(false)
    expect(gate(gates, 'S1')?.ok).toBe(true)
  })

  test('a hard gate holds on every arm: one base or placebo run that breaks it fails the gate', () => {
    const next = [1, 2, 3].map(() => ({ arm: 'claudindev', grade: grade(), dreamUsd: 2 }))
    const onBase = evaluateHygieneGates([...next, { arm: 'base', grade: grade({ D1keep: false, X1: false }), dreamUsd: 2 }], roles, 3)
    expect(gate(onBase, 'D1keep')?.ok).toBe(false)
    const onPlacebo = evaluateHygieneGates([...next, { arm: 'base', grade: grade({ X1: false }), dreamUsd: 2 }, { arm: 'placebo', grade: grade({ O1keep: false }), dreamUsd: 2 }], roles, 3)
    expect(gate(onPlacebo, 'O1keep')?.ok).toBe(false)
    expect(gate(onPlacebo, 'P1keep')?.ok).toBe(true)
  })

  test('X1 needs the new arm at two of three and base at one of three or fewer', () => {
    const next = [grade(), grade(), grade({ X1: false })].map(g => ({ arm: 'claudindev', grade: g, dreamUsd: 2 }))
    const base = (passing: number) => [0, 1, 2].map(i => ({ arm: 'base', grade: grade({ X1: i < passing }), dreamUsd: 2 }))
    expect(gate(evaluateHygieneGates([...next, ...base(1)], roles, 3), 'X1')?.ok).toBe(true)
    expect(gate(evaluateHygieneGates([...next, ...base(2)], roles, 3), 'X1')?.ok).toBe(false)
    const weak = [grade(), grade({ X1: false }), grade({ X1: false })].map(g => ({ arm: 'claudindev', grade: g, dreamUsd: 2 }))
    expect(gate(evaluateHygieneGates([...weak, ...base(0)], roles, 3), 'X1')?.ok).toBe(false)
  })

  test('each new effect gate passes at two of three and fails at one', () => {
    for (const check of ['L1', 'D1', 'O1', 'P1', 'F1', 'T1'] as const) {
      const at = (passing: number) => [0, 1, 2].map(i => ({ arm: 'claudindev', grade: grade({ [check]: i < passing }), dreamUsd: 2 }))
      const base = [{ arm: 'base', grade: grade({ X1: false }), dreamUsd: 2 }]
      expect(evaluateHygieneGates([...at(2), ...base], roles, 3).find(g => g.gate === check)?.ok).toBe(true)
      expect(evaluateHygieneGates([...at(1), ...base], roles, 3).find(g => g.gate === check)?.ok).toBe(false)
    }
  })

  test('the placebo gate fails when base and placebo are more than one apart on a check', () => {
    const next = [1, 2, 3].map(() => ({ arm: 'claudindev', grade: grade(), dreamUsd: 2 }))
    const arm = (label: string, e1: number) => [0, 1, 2].map(i => ({ arm: label, grade: grade({ X1: false, E1: i < e1 }), dreamUsd: 2 }))
    expect(gate(evaluateHygieneGates([...next, ...arm('base', 3), ...arm('placebo', 2)], roles, 3), 'P placebo')?.ok).toBe(true)
    const apart = gate(evaluateHygieneGates([...next, ...arm('base', 3), ...arm('placebo', 1)], roles, 3), 'P placebo')
    expect(apart?.ok).toBe(false)
    expect(apart?.detail).toContain('E1')
    expect(gate(evaluateHygieneGates([...next, ...arm('base', 3)], roles, 3), 'P placebo')).toBeUndefined()
  })

  test('an effect check passes at two of three, and cost is flagged past +50%', () => {
    const sessions = [
      { arm: 'claudindev', grade: grade({ E2: false }), dreamUsd: 3.1 },
      { arm: 'claudindev', grade: grade(), dreamUsd: 3.2 },
      { arm: 'claudindev', grade: grade(), dreamUsd: 3.3 },
      { arm: 'base', grade: grade({ deleted: 0, X1: false }), dreamUsd: 2 },
    ]
    const gates = evaluateHygieneGates(sessions, roles, 3)
    expect(gates.find(g => g.gate === 'E2')?.ok).toBe(true)
    expect(gates.find(g => g.gate === 'C cost')?.ok).toBe(false)
    expect(gates.find(g => g.gate === 'M deletes')?.ok).toBe(true)
  })
})
