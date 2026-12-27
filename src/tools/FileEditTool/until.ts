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
 * A/B (edit-until-ab.ts, Sonnet 5.6) 16 of 20 sessions took it, all of them
 * came out right, and the median cost was $0.090 against the placebo's $0.103
 * (scripts/bench/results/edit-until-2026-12.md).
 *
 * FileEditTool.resolveInput turns it into the plain Edit it stands for before
 * anything looks at the call, so permission, diff, hooks, the classifier and
 * call() see an ordinary `old_string`; the transcript keeps the short form.
 * It covers whole lines: an anchor quoted without its indentation, or with
 * the newline before it, means the same line, and a rewrite keeps either.
 *
 * The flag is read when the schema is built. Off, the schema and every Edit
 * are what they were, and an `until` sent anyway fails the strict parse.
 */
import { z } from 'zod/v4'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { countLines } from 'src/tools/shared/servedRegion.js'

// A plain optional string, and a null is read as unset: no other built-in tool
// sends a list of types, and Gemini behind an OpenAI-style endpoint answers one
// with a 400. Anthropic's own API gets one all the same (withNullableUntil).
const untilSchema = () =>
  z
    .preprocess(value => value ?? undefined, z.string().optional())
    .describe(
      'For a block of about 10 lines or more: replaces, or deletes, whole lines without quoting them all — from the line where old_string starts to the line before the one where this text next occurs. old_string is then just enough to find the first line. Exact text, not a pattern; the line it is on stays.',
    )

/** The `until` field for Edit's input schema, absent at runtime with the flag off. */
export function untilSchemaFields(): { until: ReturnType<typeof untilSchema> } {
  return (isEnvDefinedFalsy(process.env.CLAUDIN_EDIT_UNTIL) ? {} : { until: untilSchema() }) as {
    until: ReturnType<typeof untilSchema>
  }
}

/**
 * Edit's input schema with `until` as `["string", "null"]`. Claude reaches for
 * the field more often that way: in 8 of 12 sessions, against 2 of 12 as a
 * plain optional string (scripts/bench/results/edit-until-2026-12.md).
 */
export function withNullableUntil<S extends { properties?: unknown }>(schema: S): S {
  const properties = schema.properties as Record<string, object> | undefined
  if (!properties?.until) return schema
  return { ...schema, properties: { ...properties, until: { ...properties.until, type: ['string', 'null'] } } }
}

const FIRST_TEXT_RE = /\S/
const INDENTATION_RE = /^[ \t]+$/
const TRAILING_BLANK_LINES_RE = /(?:\n[ \t]*)+$/

const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1
const lineNumber = (text: string, at: number): number => countLines(text, 0, at) + 1

export type ExpandedEdit = { old_string: string; new_string: string; note: string }

/**
 * new_string as the whole lines it stands for: with the indentation of the
 * first one when old_string left it out and new_string brings none, and
 * without the newline before the block when old_string quotes that too.
 */
function wholeLines(newString: string, quotedNewlines: number, before: string): string {
  let text = newString.replace(TRAILING_BLANK_LINES_RE, '')
  for (let n = quotedNewlines; n > 0 && text.startsWith('\n'); n--) text = text.slice(1)
  return INDENTATION_RE.test(before) && /^\S/.test(text) ? before + text : text
}

/**
 * The plain Edit that `until` stands for. `oldString` occurs in `file` exactly
 * once, which the caller checked. All of it stays in the old side, what it
 * quotes around the covered lines included, so that one occurs once too.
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
  const firstText = oldString.search(FIRST_TEXT_RE)
  const from = lineStart(file, quotedFrom + firstText)
  const to = lineStart(file, found + Math.max(0, until.search(FIRST_TEXT_RE)))
  if (to < quotedTo) {
    return { error: `until starts on line ${lineNumber(file, to)}, which old_string covers; it must start on a later line. Nothing was changed.` }
  }

  const covered = file.slice(from, to)
  const start = Math.min(from, quotedFrom)
  const end = Math.max(to, quotedFrom + oldString.length)
  // The blank lines before `until` go with a deleted block and stay under a
  // rewritten one, whatever new_string ends with.
  const kept = newString.trim() === ''
    ? ''
    : wholeLines(newString, countLines(oldString, 0, firstText), file.slice(from, quotedFrom)) + TRAILING_BLANK_LINES_RE.exec(covered)![0]
  const first = lineNumber(file, from)
  const last = lineNumber(file, from + covered.trimEnd().length)
  const again = file.indexOf(until, found + until.length)
  return {
    old_string: file.slice(start, end),
    new_string: file.slice(start, from) + kept + file.slice(to, end),
    note: `until: the edit covers lines ${first}-${last} of the file as it was (${last - first + 1} lines). Line ${lineNumber(file, to)}, where until starts, stays${again < 0 ? '' : `; until occurs again on line ${lineNumber(file, again)}`}.`,
  }
}
