// What failed in a call whose result is no error: a command a pipe hid the exit code of, a check in its
// `then`, a patch that landed in part. The transcript counts it like any failure. The response chain is
// stricter (responseChain.ts): it also stops at a check that has not passed yet, or was not let run.
import { isUnansweredHiddenExit } from 'src/agent/tools/responseChain.js'

/** In a word or two, or undefined when nothing did. A sub-agent's messages carry no result to read it from. */
export function quietFailure(result: unknown): string | undefined {
  if (isUnansweredHiddenExit(result)) return 'failed'
  const { then, notApplied } = (result ?? {}) as { then?: { exitCode: number | null }[]; notApplied?: unknown[] }
  // No code is a check that was interrupted, or went to the background and can still pass.
  if (Array.isArray(then) && then.some(run => run?.exitCode)) return 'check failed'
  return Array.isArray(notApplied) && notApplied.length > 0 ? 'partly applied' : undefined
}
