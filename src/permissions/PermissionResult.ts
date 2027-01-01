// Types extracted to src/shared/types/permissions.ts to break import cycles
import type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDecision,
  PermissionDecisionReason,
  PermissionDenyDecision,
  PermissionMetadata,
  PermissionResult,
} from 'src/shared/types/permissions.js'

// Re-export for backwards compatibility
export type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDecision,
  PermissionDecisionReason,
  PermissionDenyDecision,
  PermissionMetadata,
  PermissionResult,
}

/**
 * `result`, and under it the result of every part of a compound command: a
 * chain merges those of its commands, and a pipeline those of its segments.
 */
function partsOf(result: PermissionResult): PermissionResult[] {
  const reason = result.decisionReason
  if (reason?.type !== 'subcommandResults') return [result]
  return [result, ...[...reason.reasons.values()].flatMap(partsOf)]
}

/**
 * Whether some part of `result` asks in every mode: for an ask rule of the
 * user's, or for a protected path. bypassPermissions, a tool-wide allow and a
 * hook's allow do not answer that one for them.
 */
export function asksInEveryMode(result: PermissionResult): boolean {
  return partsOf(result).some(
    ({ behavior, decisionReason: reason }) =>
      behavior === 'ask' &&
      (reason?.type === 'safetyCheck' || (reason?.type === 'rule' && reason.rule.ruleBehavior === 'ask')),
  )
}

/** The one of `results` that binds: a deny, then an ask that holds in every mode, then the first other that is no allow. */
export function strictest(results: readonly PermissionResult[]): PermissionResult | undefined {
  return (
    results.find(result => result.behavior === 'deny') ??
    results.find(asksInEveryMode) ??
    results.find(result => result.behavior === 'ask' || result.behavior === 'passthrough')
  )
}

/** Whether some part of `result` is a protected path that the classifier of auto mode may not approve either. */
export function onlyTheUserMayApprove(result: PermissionResult): boolean {
  return partsOf(result).some(
    ({ decisionReason: reason }) => reason?.type === 'safetyCheck' && !reason.classifierApprovable,
  )
}

// Helper function to get the appropriate prose description for rule behavior
export function getRuleBehaviorDescription(
  permissionResult: PermissionResult['behavior'],
): string {
  switch (permissionResult) {
    case 'allow':
      return 'allowed'
    case 'deny':
      return 'denied'
    default:
      return 'asked for confirmation for'
  }
}
