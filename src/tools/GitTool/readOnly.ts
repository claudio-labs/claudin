/**
 * Whether a Git tool command only reads — the verdict plan mode, the auto-mode
 * classifier's fast path (`permissions/classifierDecision.ts`) and the batch
 * runner's "a failed read does not stop the reads after it" all trust.
 *
 * Two halves, each owned elsewhere: the git/gh command in front of any pipe is
 * the grammar's allowlist (`GitCommandAccepted.readOnly`), and every filter
 * after it is Bash's own read-only validator, segment by segment — the same
 * test Bash applies to `git log | grep x`, so there is no second allowlist to
 * keep in step. `grep`, `wc -l`, `sed -n 1,40p` pass; `sed -i`, `sort -o f`
 * and anything with an expansion do not.
 *
 * Its own module because the grammar cannot ask Bash: the Bash tool reads the
 * grammar (`redirect.ts`, `BashTool/commandSemantics.ts`), and importing the
 * validator there would close the cycle `readOnly.test.ts` guards against.
 */

import { isReadOnlyCommandSegment } from 'src/tools/BashTool/readOnlyValidation.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
import { type GitCommandAccepted, parseGitCommand } from 'src/tools/GitTool/grammar.js'

/** Fail-closed: anything unparsed or unrecognised counts as mutating. */
export function isReadOnlyGitCommand(raw: string): boolean {
  const parsed = parseGitCommand(raw)
  return parsed.ok && parsed.readOnly && parsed.filters.every(isReadOnlyCommandSegment)
}

/**
 * A batch is read-only only when EVERY element is, so a mixed batch is refused
 * in plan mode rather than half-executed. An empty list is not read-only —
 * there is nothing to vouch for.
 */
export function isReadOnlyGitBatch(commands: readonly string[]): boolean {
  return commands.length > 0 && commands.every(isReadOnlyGitCommand)
}

/**
 * Why an accepted command's filter cannot run here, or null when every one
 * only reads. The grammar accepted its verb; this is the arguments: `sed -i`
 * edits a file, `sort -o` writes one. A git write in front still runs, asking
 * like any write; a filter that does more than read is a second operation in
 * the pipeline, and that belongs in Bash.
 */
export function filterRefusal(parsed: GitCommandAccepted): string | null {
  const writing = parsed.filters.find(filter => !isReadOnlyCommandSegment(filter))
  if (writing === undefined) return null
  return `\`${oneLineCommand(parsed.command)}\` pipes into \`${oneLineCommand(writing)}\`, which Bash's read-only check does not pass, and this tool only pipes git into a filter that reads. Use Bash for that pipeline.`
}
