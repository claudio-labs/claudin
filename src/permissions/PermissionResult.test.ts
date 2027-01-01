import { expect, test } from 'bun:test'

import { type PermissionDecisionReason, type PermissionResult, strictest } from 'src/permissions/PermissionResult.js'

const result = (behavior: 'ask' | 'deny' | 'passthrough', decisionReason: PermissionDecisionReason): PermissionResult => ({
  behavior,
  message: '',
  decisionReason,
})
const rule = (ruleBehavior: 'allow' | 'deny' | 'ask'): PermissionDecisionReason => ({
  type: 'rule',
  rule: { source: 'localSettings', ruleBehavior, ruleValue: { toolName: 'Bash', ruleContent: 'npm publish:*' } },
})

test('strictest: a deny, then what asks in every mode, then any other that is no allow', () => {
  const allowed: PermissionResult = { behavior: 'allow', updatedInput: {}, decisionReason: rule('allow') }
  const other = result('passthrough', { type: 'other', reason: 'needs approval' })
  const byRule = result('ask', rule('ask'))
  const protectedPath = result('ask', { type: 'safetyCheck', reason: 'sensitive file', classifierApprovable: true })
  const denied = result('deny', rule('deny'))

  expect(strictest([allowed])).toBeUndefined()
  expect(strictest([allowed, other])).toBe(other)
  expect(strictest([other, byRule])).toBe(byRule)
  expect(strictest([other, protectedPath])).toBe(protectedPath)
  expect(strictest([protectedPath, denied])).toBe(denied)
})
