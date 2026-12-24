/**
 * Whether a Git tool command only reads — the verdict plan mode, the auto-mode
 * classifier's fast path (`permissions/classifierDecision.ts`) and the batch
 * runner's "a failed read does not stop the reads after it" all trust.
 *
 * Three parts, each owned elsewhere: the git/gh command in front of any pipe is
 * the grammar's allowlist (`GitCommandAccepted.readOnly`), a directory it is
 * pointed at has to be a checkout of this repository (`isCheckoutRootOf`) —
 * another one's config can make `git status` run a program — and every filter
 * after it is Bash's own read-only validator, segment by segment — the same
 * test Bash applies to `git log | grep x`, so there is no second allowlist to
 * keep in step. `grep`, `wc -l`, `sed -n 1,40p` pass; `sed -i`, `sort -o f`
 * and anything with an expansion do not.
 *
 * Its own module because the grammar cannot ask Bash: the Bash tool reads the
 * grammar (`redirect.ts`, `BashTool/commandSemantics.ts`), and importing the
 * validator there would close the cycle `readOnly.test.ts` guards against.
 */

import { resolve } from 'path'
import { getProjectRoot } from 'src/platform/bootstrap/state.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { isReadOnlyCommandSegment } from 'src/tools/BashTool/readOnlyValidation.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
import { type GitCommandAccepted, parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { isCheckoutRootOf } from 'src/vcs/git/git.js'

/**
 * Fail-closed: anything unparsed or unrecognised counts as mutating. `cwd` is
 * where the command runs, for a relative `-C`; the verdict does not vouch for it.
 */
export function isReadOnlyGitCommand(raw: string, cwd: string = getCwd()): boolean {
  const parsed = parseGitCommand(raw)
  return (
    parsed.ok &&
    parsed.readOnly &&
    (parsed.dir === undefined || isCheckoutRootOf(resolve(cwd, parsed.dir), getProjectRoot())) &&
    parsed.filters.every(isReadOnlyCommandSegment)
  )
}

/**
 * A batch is read-only only when EVERY element is, so a mixed batch is refused
 * in plan mode rather than half-executed. An empty list is not read-only —
 * there is nothing to vouch for. A `cwd` of its own has to be a checkout of
 * this repository, like the directory of a `-C`.
 */
export function isReadOnlyGitBatch(commands: readonly string[], cwd?: string): boolean {
  return (
    commands.length > 0 &&
    (cwd === undefined || isCheckoutRootOf(resolve(cwd), getProjectRoot())) &&
    commands.every(command => isReadOnlyGitCommand(command, cwd))
  )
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
