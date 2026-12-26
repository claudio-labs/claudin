/**
 * `until` on Edit: replace or delete a long block by quoting its first line
 * and the text that comes after it.
 *
 * Why: an Edit quotes every line it takes out, so the model cuts long blocks
 * with a Python script instead (`s[:s.index(A)] + new + s[s.index(B):]`, 114
 * of them in 18 days of sessions), where the user sees no diff before the
 * write and `/rewind` may not know the file. This is that cut as an Edit.
 *
 * On by default since 2026-12-26; `CLAUDIN_EDIT_UNTIL=0` turns it off. In the
 * A/B (edit-until-ab.ts, Sonnet 5.6, N=8) 32 of 32 long blocks went through
 * it, every session was right, and the median cost was $0.090 against the
 * placebo's $0.103 (scripts/bench/results/edit-until-2026-12.md).
 *
 * FileEditTool.resolveInput turns it into the plain Edit it stands for before
 * anything looks at the call, so permission, diff, hooks, the classifier and
 * call() see an ordinary `old_string`; the transcript keeps the short form.
 * It covers whole lines: an anchor quoted without its indentation, or with
 * the newline before it, means the same line.
 *
 * The flag is read when the schema is built. Off, the schema and every Edit
 * are what they were, and an `until` sent anyway fails the strict parse.
 */
import { z } from 'zod/v4'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'

const untilSchema = () =>
  z
    .string()
    .nullish()
    .describe(
      'For a block of about 10 lines or more: replaces, or deletes, whole lines without quoting them all — from the line where old_string starts to the line before the one where this text next occurs. old_string is then just enough to find the first line. Exact text, not a pattern; the line it is on stays.',
    )

/** The `until` field for Edit's input schema, absent at runtime with the flag off. */
export function untilSchemaFields(): { until: ReturnType<typeof untilSchema> } {
  return (isEnvDefinedFalsy(process.env.CLAUDIN_EDIT_UNTIL) ? {} : { until: untilSchema() }) as {
    until: ReturnType<typeof untilSchema>
  }
}

const FIRST_TEXT_RE = /\S/
const TRAILING_BLANK_LINES_RE = /(?:\n[ \t]*)+$/

const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1

function lineNumber(text: string, at: number): number {
  let line = 1
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) line++
  return line
}

export type ExpandedEdit = { old_string: string; new_string: string; note: string }

/**
 * The plain Edit that `until` stands for. `oldString` occurs in `file` exactly
 * once, which the caller checked.
 */
export function expandUntil(
  file: string,
  oldString: string,
  newString: string,
  until: string,
): ExpandedEdit | { error: string } {
  const quotedFrom = file.indexOf(oldString)
  const quotedTo = quotedFrom + oldString.trimEnd().length
  const found = file.indexOf(until, quotedTo)
  if (found < 0) {
    const elsewhere = file.indexOf(until)
    return {
      error: `until does not occur after old_string (line ${lineNumber(file, quotedFrom)})${elsewhere < 0 ? '' : `; it is on line ${lineNumber(file, elsewhere)}, before it`}. Nothing was changed.`,
    }
  }
  const from = lineStart(file, quotedFrom + oldString.search(FIRST_TEXT_RE))
  const to = lineStart(file, found + Math.max(0, until.search(FIRST_TEXT_RE)))
  if (to < quotedTo) {
    return { error: `until starts on line ${lineNumber(file, to)}, which old_string covers; it must start on a later line. Nothing was changed.` }
  }

  const covered = file.slice(from, to)
  // The blank lines before `until` go with a deleted block and stay under a
  // rewritten one, whatever new_string ends with.
  const deletes = newString.trim() === ''
  const oldLines = deletes ? covered : covered.replace(TRAILING_BLANK_LINES_RE, '')
  const first = lineNumber(file, from)
  const last = first + oldLines.trimEnd().split('\n').length - 1
  return {
    old_string: oldLines,
    new_string: deletes ? '' : newString.replace(TRAILING_BLANK_LINES_RE, ''),
    note: `until: the edit covers lines ${first}-${last} of the file as it was (${last - first + 1} lines). Line ${lineNumber(file, to)}, where until starts, stays.`,
  }
}
