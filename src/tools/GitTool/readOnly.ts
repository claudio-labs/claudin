/**
 * Whether a Git tool command only reads — the verdict plan mode and the
 * auto-mode classifier's fast path (`permissions/classifierDecision.ts`) trust.
 *
 * A read runs unasked, so each part has to pass an allowlist that knows the
 * flags, not only the subcommand as the grammar's `readOnly` does — and the
 * lists are the shell tools', so there is no second one to keep in step:
 *
 * - a git command, Bash's own verdict on it;
 * - a gh command, which Bash always asks about, `ghReadOnly.ts`;
 * - every filter after a pipe, Bash's validator, segment by segment — the same
 *   test it applies to `git log | grep x`. `grep`, `wc -l`, `sed -n 1,40p`
 *   pass; `sed -i`, `sort -o f` and anything with an expansion do not;
 * - the directory it runs in, when the call names one with `cwd` or a leading
 *   `git -C`: a checkout of this repository. Another one's config can make
 *   `git status` run a program.
 *
 * Its own module because the grammar cannot ask Bash: the Bash tool reads the
 * grammar (`redirect.ts`, `BashTool/commandSemantics.ts`), and importing the
 * validator there would close the cycle `readOnly.test.ts` guards against.
 */

import { isAbsolute } from 'path'
import { getProjectRoot } from 'src/platform/bootstrap/state.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { checkReadOnlyConstraints, isReadOnlyCommandSegment } from 'src/tools/BashTool/readOnlyValidation.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
import { ghOnlyReads } from 'src/tools/GitTool/ghReadOnly.js'
import { type GitCommandAccepted, type ParsedGitCommand, parseGitCommand } from 'src/tools/GitTool/grammar.js'
import { isCheckoutRootOf } from 'src/vcs/git/git.js'

/** A plain directory, with nothing in it that bash would change. */
const LEADING_DIR_RE = /^git -C ([\w.@+/-]+) /

/** Line breaks bash joins, or passes on, where the validators end a word. No recorded command has one. */
const JOINED_LINE_RE = /\r|\\\n/

/** `raw` as it reads from inside the directory of a leading `git -C`, and that directory. */
function parseInDir(raw: string): { dir: string | undefined; parsed: ParsedGitCommand } {
  const sent = raw.trim()
  return { dir: LEADING_DIR_RE.exec(sent)?.[1], parsed: parseGitCommand(sent.replace(LEADING_DIR_RE, 'git ')) }
}

/**
 * Whether the command reads as far as the grammar tells. Not a permission: it
 * says how `run.ts` takes a failure — the exit code may be an answer, and the
 * reads behind it still run.
 */
export function looksReadOnly(raw: string): boolean {
  const { parsed } = parseInDir(raw)
  return parsed.ok && parsed.readOnly && parsed.filters.every(isReadOnlyCommandSegment)
}

/**
 * Fail-closed: anything unparsed or unrecognised counts as mutating. `cwd` is
 * where the command runs, for a relative `-C`; the verdict does not vouch for it.
 */
export function isReadOnlyGitCommand(raw: string, cwd: string = getCwd()): boolean {
  const { dir, parsed } = parseInDir(raw)
  return (
    parsed.ok &&
    !JOINED_LINE_RE.test(raw) &&
    (dir === undefined || isCheckoutRootOf(isAbsolute(dir) ? dir : `${cwd}/${dir}`, getProjectRoot())) &&
    (parsed.binary === 'gh'
      ? ghOnlyReads(parsed)
      : checkReadOnlyConstraints({ command: parsed.core }, false).behavior === 'allow') &&
    parsed.filters.every(isReadOnlyCommandSegment)
  )
}

/**
 * A batch is read-only only when EVERY element is, so a mixed batch is refused
 * in plan mode rather than half-executed. An empty list is not read-only —
 * there is nothing to vouch for.
 */
export function isReadOnlyGitBatch(commands: readonly string[], cwd?: string): boolean {
  return (
    commands.length > 0 &&
    (cwd === undefined || isCheckoutRootOf(cwd, getProjectRoot())) &&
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
