import { formatImageRef } from 'src/agent/history.js'
import type { PastedContent } from 'src/platform/config/config.js'
import type { OptionNotes } from 'src/tools/AskUserQuestionTool/optionNotes.js'

const MARKERS_RE = /\[Image #\d+\]/g

/** What stands in a note for an image pasted there. */
export type NoteMarker = {
  /** `[Image #N]` */
  marker: string
  /** The space put before it, or ''. */
  gap: string
  /** The path it was dropped as, or '' when it came from the clipboard. */
  typed: string
}

export type NoteImage = NoteMarker & {
  /** Settles once it was read; null when there was no image. */
  image: Promise<PastedContent | null>
}

/** The notes with a marker gone back to what was typed. */
export function withoutMarker(notes: OptionNotes, { marker, gap, typed }: NoteMarker): OptionNotes {
  return Object.fromEntries(
    Object.entries(notes).map(([label, note]) => [
      label,
      note.replaceAll(gap + marker, () => typed).replaceAll(marker, () => typed),
    ]),
  )
}

/** The images the notes still name. */
export function imagesNamedIn(notesByQuestion: Record<string, OptionNotes>, pasted: NoteImage[]): NoteImage[] {
  const text = Object.values(notesByQuestion).flatMap(notes => Object.values(notes)).join('\n')
  return pasted.filter(({ marker }) => text.includes(marker))
}

/**
 * The notes, by question, and the images they name, once those were read. A
 * marker with no image behind it goes back to what was typed.
 */
export async function settleNoteImages(
  notesByQuestion: Record<string, OptionNotes>,
  named: NoteImage[],
): Promise<{ notesByQuestion: Record<string, OptionNotes>; images: PastedContent[] }> {
  let settled = notesByQuestion
  const images: PastedContent[] = []
  for (const noteImage of named) {
    const read = await noteImage.image
    if (read) {
      images.push(read)
      continue
    }
    settled = Object.fromEntries(
      Object.entries(settled).map(([question, notes]) => [question, withoutMarker(notes, noteImage)]),
    )
  }
  return { notesByQuestion: settled, images }
}

/**
 * Formatted notes with the file of each dropped image in its marker: the model
 * needs the path to do anything with the image but look at it.
 */
export function addImagePaths(notes: string | undefined, images: PastedContent[]): string | undefined {
  return images.reduce(
    (text, { id, sourcePath }) =>
      sourcePath ? text?.replaceAll(formatImageRef(id), () => `[Image #${id}: ${sourcePath}]`) : text,
    notes,
  )
}

/**
 * Where the cursor of a note goes when a marker went back to what was typed.
 * Past the marker, it keeps its distance to the end. Before it, only the gap
 * put there with the marker can have gone.
 */
export function cursorAfterLoss(before: string, after: string, offset: number): number {
  const lost = before.match(MARKERS_RE)?.find(marker => !after.includes(marker)) ?? ''
  if (offset > before.indexOf(lost)) return Math.max(0, after.length - (before.length - offset))
  return after.startsWith(before.slice(0, offset)) ? offset : offset - 1
}

/**
 * The nearer end of the marker the cursor is inside of, if it is in one. Up and
 * down can leave it there, where the next key would break the marker, and its
 * image would not be sent.
 */
export function cursorOutOfMarkers(note: string, offset: number): number {
  for (const { 0: marker, index: start } of note.matchAll(MARKERS_RE)) {
    const end = start + marker.length
    if (offset > start && offset < end) return offset - start < end - offset ? start : end
  }
  return offset
}
