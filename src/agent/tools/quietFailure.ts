// What failed in a call whose result is no error: a command a pipe hid the exit code of, a check in its
// `then`, a patch that landed in part. The transcript counts it like any failure; the response chain
// stops at the first two (responseChain.ts).
import { isUnansweredHiddenExit } from 'src/agent/tools/responseChain.js'
import { thenFailed } from 'src/tools/shared/editThen/editThenShape.js'

/** In a word or two, or undefined when nothing did. A sub-agent's messages carry no result to read it from. */
export function quietFailure(result: unknown): string | undefined {
  if (isUnansweredHiddenExit(result)) return 'failed'
  if (thenFailed(result)) return 'check failed'
  const { notApplied } = (result ?? {}) as { notApplied?: unknown }
  return Array.isArray(notApplied) && notApplied.length > 0 ? 'partly applied' : undefined
}
