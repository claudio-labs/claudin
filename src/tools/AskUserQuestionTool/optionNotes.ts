import type { Question } from 'src/tools/AskUserQuestionTool/AskUserQuestionTool.js'

/** The notes the user wrote on a question's options, keyed by option label. */
export type OptionNotes = Record<string, string>

const WHITESPACE_RUN_RE = /\s+/g
const IMAGE_WITH_PATH_RE = /(\[Image #\d+): .*?\.(?:png|jpe?g|gif|webp)\]/gi

/** A note as it is shown and sent: one line, whitespace runs collapsed. */
export function normalizeNote(note: string): string {
  return note.replace(WHITESPACE_RUN_RE, ' ').trim()
}

export function replaceInNotes(notes: OptionNotes, from: string, to: string): OptionNotes {
  return Object.fromEntries(
    Object.entries(notes).map(([label, note]) => [label, note.replaceAll(from, () => to)]),
  )
}

/**
 * A question's notes as `annotations[question].notes` carries them to the
 * model: one `"<label>": <note>` line per commented option, in option order.
 * A note on an option the question no longer has is dropped.
 */
export function formatOptionNotes(
  question: Question,
  notes: OptionNotes | undefined,
): string | undefined {
  if (!notes) return undefined
  const lines = question.options.flatMap(option => {
    const note = normalizeNote(notes[option.label] ?? '')
    return note ? [`"${option.label}": ${note}`] : []
  })
  return lines.length > 0 ? lines.join('\n') : undefined
}

/**
 * The lines of a formatted `notes` string, for the review and the transcript.
 * The path a marker carries is for the model: `[Image #1: /a/b.png]` shows as
 * it was typed, `[Image #1]`.
 */
export function noteLines(notes: string | undefined): string[] {
  if (!notes) return []
  return notes
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => line.replace(IMAGE_WITH_PATH_RE, '$1]'))
}
