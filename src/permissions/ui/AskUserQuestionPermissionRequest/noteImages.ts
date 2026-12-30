import { formatImageRef } from 'src/agent/history.js'
import type { PastedContent } from 'src/platform/config/config.js'
import { type OptionNotes, replaceInNotes } from 'src/tools/AskUserQuestionTool/optionNotes.js'

/** An image pasted in a note, whose text only holds its marker. */
export type NoteImage = {
  /** `[Image #N]` */
  marker: string
  /** The path it was dropped as, or '' when it came from the clipboard. */
  typed: string
  /** Settles once it was read; null when there was no image. */
  image: Promise<PastedContent | null>
}

/**
 * The notes, by question, and the images they still name, once those were
 * read. A marker with no image behind it goes back to what was typed.
 */
export async function settleNoteImages(
  notesByQuestion: Record<string, OptionNotes>,
  pasted: NoteImage[],
): Promise<{ notesByQuestion: Record<string, OptionNotes>; images: PastedContent[] }> {
  const settled = { ...notesByQuestion }
  const images: PastedContent[] = []
  for (const { marker, typed, image } of pasted) {
    const naming = Object.keys(settled).filter(question =>
      Object.values(settled[question]!).some(note => note.includes(marker)),
    )
    if (naming.length === 0) continue
    const read = await image
    if (read) {
      images.push(read)
      continue
    }
    for (const question of naming) {
      settled[question] = replaceInNotes(settled[question]!, marker, typed)
    }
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
