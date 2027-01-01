import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  asksInEveryMode,
  onlyTheUserMayApprove,
  type PermissionDecisionReason,
  type PermissionResult,
} from 'src/permissions/PermissionResult.js'

const ask = (decisionReason?: PermissionDecisionReason): PermissionResult => ({
  behavior: 'ask',
  message: 'asked',
  decisionReason,
})
const rule = (ruleBehavior: 'allow' | 'deny' | 'ask'): PermissionDecisionReason => ({
  type: 'rule',
  rule: { source: 'localSettings', ruleBehavior, ruleValue: { toolName: 'Bash', ruleContent: 'npm publish:*' } },
})
const protectedPath = (classifierApprovable: boolean): PermissionDecisionReason => ({
  type: 'safetyCheck',
  reason: 'sensitive file',
  classifierApprovable,
})
const other: PermissionDecisionReason = { type: 'other', reason: 'outside the working directory' }
const allowed: PermissionResult = { behavior: 'allow', updatedInput: {}, decisionReason: rule('allow') }
/** The result of `a && b`, or of `a | b`. */
const compound = (...parts: PermissionResult[]): PermissionResult =>
  ask({ type: 'subcommandResults', reasons: new Map(parts.map((part, i) => [`command ${i}`, part])) })

describe('asksInEveryMode', () => {
  test.each([
    ['an ask rule', ask(rule('ask'))],
    ['a protected path', ask(protectedPath(true))],
    ['an ask rule on the second of two', compound(allowed, ask(rule('ask')))],
    ['a protected path in a segment of a pipeline in a chain', compound(allowed, compound(ask(protectedPath(true)), allowed))],
  ])('%s', (_, result) => {
    expect(asksInEveryMode(result)).toBe(true)
  })

  test.each([
    ['an ask nobody ruled', ask(other)],
    ['one with no reason', ask()],
    ['parts nobody ruled', compound(allowed, ask(other), compound(ask()))],
    ['an allow by rule', allowed],
  ])('not %s', (_, result) => {
    expect(asksInEveryMode(result)).toBe(false)
  })
})

test('onlyTheUserMayApprove: a path the classifier may not judge, in any part', () => {
  expect(onlyTheUserMayApprove(ask(protectedPath(false)))).toBe(true)
  expect(onlyTheUserMayApprove(compound(allowed, ask(protectedPath(false))))).toBe(true)
  expect(onlyTheUserMayApprove(compound(allowed, ask(protectedPath(true)), ask(rule('ask'))))).toBe(false)
})

// An allowlisted tool usually only reads, which is why it skips the classifier
// of auto mode. An ask someone decided on is not that case. The branch sits
// behind TRANSCRIPT_CLASSIFIER, which `bun test` compiles out, so its wiring is
// pinned on the source text.
test('auto mode reads both, and neither allowlist fast path skips them', () => {
  const source = readFileSync(join(import.meta.dir, 'permissions.ts'), 'utf8')
  expect(source).toContain('const mayFastPath = !asksInEveryMode(result)')
  expect(source).toMatch(/const onSafeAllowlist =\s*\n?\s*mayFastPath &&/)
  expect(source).toMatch(/const readsOnly =\s*\n?\s*mayFastPath &&/)
  expect(source).toContain('if (onlyTheUserMayApprove(result)) {')
})
