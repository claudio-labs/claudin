import { describe, expect, test } from 'bun:test'

import type { PastedContent } from 'src/platform/config/config.js'
import {
  addImagePaths,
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

describe('settleNoteImages', () => {
  test('gives the images the notes name, whatever the question', async () => {
    const notes = { one: { Alpha: 'like [Image #2]' }, two: { Gamma: '[Image #1] and this' } }
    const settled = await settleNoteImages(notes, [pasted('[Image #1]', image(1)), pasted('[Image #2]', image(2))])
    expect(settled).toEqual({ notesByQuestion: notes, images: [image(1), image(2)] })
  })

  test('does not wait for an image no note names any more', async () => {
    const never: NoteImage = { marker: '[Image #1]', gap: '', typed: '', image: new Promise(() => {}) }
    expect(await settleNoteImages({ one: { Alpha: 'like' } }, [never])).toEqual({
      notesByQuestion: { one: { Alpha: 'like' } },
      images: [],
    })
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
