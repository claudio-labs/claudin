import { describe, expect, test } from 'bun:test'

import type { PastedContent } from 'src/platform/config/config.js'
import {
  addImagePaths,
  cursorAfterLoss,
  cursorOutOfMarkers,
  imagesNamedIn,
  type NoteImage,
  settleNoteImages,
} from 'src/permissions/ui/AskUserQuestionPermissionRequest/noteImages.js'

const image = (id: number, sourcePath?: string): PastedContent => ({ id, type: 'image', content: 'AA==', sourcePath })
const pasted = (marker: string, read: PastedContent | null, typed = '', gap = ''): NoteImage => ({
  marker,
  gap,
  typed,
  image: Promise.resolve(read),
})

describe('imagesNamedIn', () => {
  test('leaves out an image no note names any more', () => {
    const [first, second] = [pasted('[Image #1]', image(1)), pasted('[Image #11]', image(11))]
    expect(imagesNamedIn({ one: { Alpha: 'like' }, two: { Gamma: 'not [Image #11]' } }, [first, second])).toEqual([second])
  })
})

describe('settleNoteImages', () => {
  test('gives the images the notes name, whatever the question', async () => {
    const notes = { one: { Alpha: 'like [Image #2]' }, two: { Gamma: '[Image #1] and this' } }
    const settled = await settleNoteImages(notes, [pasted('[Image #1]', image(1)), pasted('[Image #2]', image(2))])
    expect(settled).toEqual({ notesByQuestion: notes, images: [image(1), image(2)] })
  })

  test('a marker with no image behind it goes back to what was typed', async () => {
    const notes = { one: { Alpha: 'see [Image #1]', Beta: '[Image #2]' }, two: { Gamma: 'so [Image #3], or[Image #3]' } }
    const none = [
      pasted('[Image #1]', null, '/tmp/$&.png'),
      pasted('[Image #2]', null),
      pasted('[Image #3]', null, '', ' '),
    ]
    expect(await settleNoteImages(notes, none)).toEqual({
      notesByQuestion: { one: { Alpha: 'see /tmp/$&.png', Beta: '' }, two: { Gamma: 'so, or' } },
      images: [],
    })
  })
})

describe('addImagePaths', () => {
  test('gives the file of a dropped image, and nothing for one off the clipboard', () => {
    const notes = '"Alpha": like [Image #1], not [Image #11]\n"Beta": [Image #2]'
    expect(addImagePaths(notes, [image(1, '/tmp/$& (1).png'), image(2)])).toBe(
      '"Alpha": like [Image #1: /tmp/$& (1).png], not [Image #11]\n"Beta": [Image #2]',
    )
    expect(addImagePaths(undefined, [image(1, '/tmp/a.png')])).toBeUndefined()
  })
})

describe('cursorAfterLoss', () => {
  /** `|` is the cursor, in the note before the marker was lost and after. */
  const moved = (before: string, after: string): string => {
    const [left = '', right = ''] = before.split('|')
    const text = after.split('|').join('')
    const offset = cursorAfterLoss(left + right, text, left.length)
    return `${text.slice(0, offset)}|${text.slice(offset)}`
  }

  test('stays where it was in the text, on either side of the marker', () => {
    for (const [before, after] of [
      ['like [Image #1]|', 'like|'],
      ['the button [Image #1]| is red', 'the button| is red'],
      ['look [Image #2]| at [Image #1]', 'look| at [Image #1]'],
      ['[Image #2]|[Image #1]', '|[Image #1]'],
      ['see [Image #1] and| so on', 'see /tmp/a.png and| so on'],
      ['a|b [Image #1]', 'a|b'],
      ['ab |[Image #1]cd', 'ab|cd'],
      ['ab [Image #1] [Image #2] cd|', 'ab cd|'],
    ] as const) {
      expect(moved(before, after)).toBe(after)
    }
  })
})

describe('cursorOutOfMarkers', () => {
  test('goes to the nearer end of the marker it is in, and is left alone out of one', () => {
    const note = 'a [Image #1] b [Image #22]'
    const at = [...Array(note.length + 1).keys()].map(offset => cursorOutOfMarkers(note, offset))
    expect(at).toEqual([
      0, 1, 2, 2, 2, 2, 2, 12, 12, 12, 12, 12, 12, 13, 14, 15, 15, 15, 15, 15, 15, 26, 26, 26, 26, 26, 26,
    ])
  })
})
