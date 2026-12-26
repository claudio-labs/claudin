// Kept separate from run.ts so the collapsed group can read how a call ended
// without loading the runner.
import type { GitCommandOutcome } from 'src/tools/GitTool/types.js'

/** What stallNote (run.ts) says of a watch that stopped at its timeout, or for want of new output. */
const GAVE_UP_RE = /^(?:Still running after|No new output for) .+, nothing failed\./m

/**
 * Whether a watch stopped before what it watched did: from the result or, for a
 * sub-agent's, whose messages carry none, from the note the model read.
 * `pending` is no such stop, it is `gh pr checks` answering that they still run.
 */
export function gitGaveUp(result: unknown, text: string): boolean {
  const { outcomes } = (result ?? {}) as { outcomes?: Pick<GitCommandOutcome, 'stall'>[] }
  if (Array.isArray(outcomes)) return outcomes.some(o => o.stall && o.stall.reason !== 'pending')
  return GAVE_UP_RE.test(text)
}
