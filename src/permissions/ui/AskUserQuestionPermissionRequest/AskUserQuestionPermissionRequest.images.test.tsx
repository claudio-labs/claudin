// Images pasted in the AskUserQuestion dialog, on Other and in an option's
// note: what is shown, what reaches the model, and which number each one gets.

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { imagePasteIdsOf } from 'src/agent/messages/imagePasteIds.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import {
  type AskDialog,
  KEY,
  mountAskDialog,
  paste,
  question,
  waitForAllow,
} from 'src/permissions/ui/AskUserQuestionPermissionRequest/__testutils__/askDialogHarness.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import * as imagePaste from 'src/terminal/image/imagePaste.js'
import { clearStoredImagePaths, storeImage } from 'src/terminal/image/imageStore.js'

// 1x1 PNGs, small enough to be sent byte for byte.
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const BLUE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const ON_CLIPBOARD = { base64: RED, mediaType: 'image/png' }

const dir = mkdtempSync(join(tmpdir(), 'ask-images-'))
const red = join(dir, 'red.png')
const blue = join(dir, 'blue.png')
writeFileSync(red, Buffer.from(RED, 'base64'))
writeFileSync(blue, Buffer.from(BLUE, 'base64'))

const PREVIEWED = question({
  question: 'Which layout?',
  header: 'Layout',
  options: [
    { label: 'Grid', description: 'a grid', preview: 'GRID-PREVIEW' },
    { label: 'List', description: 'a list', preview: 'LIST-PREVIEW' },
  ],
})

const SECOND = question({
  question: 'Which two?',
  header: 'Second',
  options: [
    { label: 'Gamma', description: 'third choice' },
    { label: 'Delta', description: 'fourth choice' },
  ],
})

/** Both places a note is typed in, and the option `n` notes there. */
const NOTED = [
  ['a preview question', PREVIEWED, 'Grid'],
  ['a plain question', question(), 'Alpha'],
] as const

/** The images sent, as the base64 of each. */
function sentImages(blocks: ContentBlockParam[] | undefined): string[] {
  return (blocks ?? []).map(block =>
    block.type === 'image' && block.source.type === 'base64' ? block.source.data : `not an image: ${block.type}`,
  )
}

/** Drops `path` on the dialog and waits for what the input shows for it. */
async function drop(dialog: AskDialog, path: string, shown: string): Promise<void> {
  await dialog.press(paste(path))
  await dialog.waitForText(shown)
}

const TO_OTHER = [KEY.down, KEY.down]

// The numbers taken so far are kept for the whole process.
beforeEach(() => clearStoredImagePaths())
afterAll(() => {
  clearStoredImagePaths()
  rmSync(dir, { recursive: true, force: true })
})

describe('AskUserQuestion dialog — an image on Other', () => {
  test('is shown under it and sent with the answer', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press(...TO_OTHER)
      await drop(dialog, red, '[Image #1]')
      await dialog.press('o', 'k', KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'ok (Image attached)' })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      await dialog.cleanup()
    }
  })

  test('taken off it, leaves the next one the number it was shown with', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press(...TO_OTHER)
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.backspace)
      await waitForCondition(() => !dialog.frame().includes('[Image'), { label: 'the image gone' })
      await drop(dialog, blue, '[Image #2]')
      await dialog.press('o', 'k', KEY.enter)
      const call = await waitForAllow(dialog)
      expect(sentImages(call.contentBlocks)).toEqual([BLUE])
      // Counted by position, the transcript would label it #1 and draw the red one.
      expect(imagePasteIdsOf(call.contentBlocks, [])).toEqual([2])
    } finally {
      await dialog.cleanup()
    }
  })

  test('goes along with "Chat about this"; a note stays out of it, and so does its image', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.enter, ...TO_OTHER)
      await drop(dialog, blue, '[Image #2]')
      await dialog.press('\x0E')
      await dialog.waitForText('❯ 4. Chat about this')
      await dialog.press(KEY.enter)
      await waitForCondition(() => dialog.rejected.length === 1, { label: 'onReject' })
      expect(dialog.rejected[0]).not.toContain('[Image #1]')
      expect(sentImages(dialog.rejectedBlocks[0])).toEqual([BLUE])
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — an image in a note', () => {
  for (const [where, asked, label] of NOTED) {
    test(`${where}: a dropped file is named in the note and sent with the answer`, async () => {
      const dialog = await mountAskDialog([asked])
      try {
        await dialog.press('n')
        await dialog.waitForText('or paste an image…')
        await dialog.press(...'like')
        await drop(dialog, red, 'like [Image #1]')
        await dialog.press(KEY.enter, KEY.enter)
        const call = await waitForAllow(dialog)
        expect(call.answers).toEqual({ [asked.question]: label })
        expect(call.annotations?.[asked.question]?.notes).toBe(`"${label}": like [Image #1]`)
        expect(sentImages(call.contentBlocks)).toEqual([RED])
      } finally {
        await dialog.cleanup()
      }
    })

    for (const [key, bytes] of [['ctrl+v', KEY.ctrlV], ['cmd+v', paste('')]] as const) {
      test(`${where}: ${key} pastes the image on the clipboard`, async () => {
        const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockResolvedValue(ON_CLIPBOARD)
        const dialog = await mountAskDialog([asked])
        try {
          await dialog.press('n', ...'like', bytes)
          await dialog.waitForText('like [Image #1]')
          await dialog.press(KEY.enter, KEY.enter)
          const call = await waitForAllow(dialog)
          expect(call.annotations?.[asked.question]?.notes).toBe(`"${label}": like [Image #1]`)
          expect(sentImages(call.contentBlocks)).toEqual([RED])
        } finally {
          clipboard.mockRestore()
          await dialog.cleanup()
        }
      })
    }
  }

  test('backspace takes the image out of the answer, and the next one keeps the number it was shown with', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', ...'like')
      await drop(dialog, red, 'like [Image #1]')
      await dialog.press(KEY.backspace)
      await waitForCondition(() => !dialog.frame().includes('[Image'), { label: 'the image gone' })
      await drop(dialog, blue, 'like [Image #2]')
      await dialog.press(KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: '"Alpha": like [Image #2]' } })
      expect(sentImages(call.contentBlocks)).toEqual([BLUE])
      expect(imagePasteIdsOf(call.contentBlocks, [])).toEqual([2])
    } finally {
      await dialog.cleanup()
    }
  })

  test('n again edits the note and keeps its image', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.enter)
      await dialog.waitForText('⎿ [Image #1]')
      await dialog.press('n', ' ', ...'here', KEY.enter)
      await dialog.waitForText('⎿ [Image #1] here')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      await dialog.cleanup()
    }
  })

  test('two files dropped together are both named and sent', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, `${red} ${blue}`, '[Image #1] [Image #2]')
      await dialog.press(KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: '"Alpha": [Image #1] [Image #2]' } })
      expect(sentImages(call.contentBlocks)).toEqual([RED, BLUE])
    } finally {
      await dialog.cleanup()
    }
  })

  test('the images of several questions go in the order of their numbers, and the review names them', async () => {
    const dialog = await mountAskDialog([question(), SECOND])
    try {
      await dialog.press(KEY.tab)
      await dialog.waitForText('Which two?')
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.enter, KEY.left)
      await dialog.waitForText('Which one?')
      await dialog.press('n')
      await drop(dialog, blue, '[Image #2]')
      await dialog.press(KEY.enter, KEY.tab, KEY.tab)
      await dialog.waitForText('Review your answers')
      const flat = dialog.frame().replace(/\s+/g, ' ')
      expect(flat).toContain('Which one? ⎿ "Alpha": [Image #2]')
      expect(flat).toContain('Which two? ⎿ "Gamma": [Image #1]')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(sentImages(call.contentBlocks)).toEqual([RED, BLUE])
    } finally {
      await dialog.cleanup()
    }
  })

  test('is not Other\'s: it is neither shown there nor counted in its answer', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.enter, ...TO_OTHER, 'o', 'k')
      await dialog.waitForText('3. ok')
      expect(dialog.frame().match(/\[Image #1\]/g)).toHaveLength(1)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'ok' })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      await dialog.cleanup()
    }
  })

  test('shares its numbers with Other\'s images, and both go in that order', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.enter, ...TO_OTHER)
      await drop(dialog, blue, '[Image #2]')
      await dialog.press('o', 'k', KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'ok (Image attached)' })
      expect(call.annotations).toEqual({ 'Which one?': { notes: '"Alpha": [Image #1]' } })
      expect(sentImages(call.contentBlocks)).toEqual([RED, BLUE])
      expect(imagePasteIdsOf(call.contentBlocks, [])).toEqual([1, 2])
    } finally {
      await dialog.cleanup()
    }
  })

  test('an image read after the note was closed is left out', async () => {
    const { promise, resolve } = Promise.withResolvers<typeof ON_CLIPBOARD>()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockReturnValue(promise)
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', 'x', KEY.ctrlV, KEY.enter)
      await waitForCondition(() => !dialog.frame().includes('Note on'), { label: 'note closed' })
      resolve(ON_CLIPBOARD)
      await Bun.sleep(50)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: '"Alpha": x' } })
      expect(call.contentBlocks).toBeUndefined()
    } finally {
      clipboard.mockRestore()
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — a dialog image never takes a number in use', () => {
  for (const [place, keys] of [['on Other', TO_OTHER], ['in a note', ['n']]] as const) {
    test(`${place}: it follows the conversation's, whose file stays as it was`, async () => {
      const first = await storeImage({ id: 1, type: 'image', content: RED, mediaType: 'image/png' })
      const dialog = await mountAskDialog([question()])
      try {
        await dialog.press(...keys)
        await drop(dialog, blue, '[Image #2]')
        // Long enough for a write to #1 to have landed.
        await Bun.sleep(50)
        expect(readFileSync(first!).toString('base64')).toBe(RED)
      } finally {
        await dialog.cleanup()
      }
    })
  }

  test('a resumed conversation counts too, though its files are not in the store', async () => {
    const messages = [createUserMessage({ content: 'look at [Image #4]', imagePasteIds: [4] })]
    const dialog = await mountAskDialog([question()], { messages })
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #5]')
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — text pasted in a note', () => {
  test('lands at the cursor', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', 'a', 'b', KEY.left, paste('X Y'))
      await dialog.waitForText('Note on "Alpha": aX Yb')
      // And the cursor follows it.
      await dialog.press('!')
      await dialog.waitForText('Note on "Alpha": aX Y!b')
    } finally {
      await dialog.cleanup()
    }
  })

  test('keeps its lines apart and drops its colors', async () => {
    const dialog = await mountAskDialog([PREVIEWED])
    try {
      await dialog.press('n', paste('one \x1B[31mred\x1B[0m\rtwo'))
      await dialog.waitForText('Notes: one red')
      // The preview draws a saved note as it was typed, and a raw \r would run
      // the two lines together.
      await dialog.press(KEY.enter)
      expect(dialog.frame()).toMatch(/Notes: one red *\n +two/)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations?.['Which layout?']?.notes).toBe('"Grid": one red two')
    } finally {
      await dialog.cleanup()
    }
  })

  test('the path of an image that cannot be read stays as text', async () => {
    const missing = join(dir, 'missing.png')
    const dialog = await mountAskDialog([question()], { columns: 200 })
    try {
      await dialog.press('n')
      await drop(dialog, missing, missing)
      await dialog.press(KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": ${missing}` } })
      expect(call.contentBlocks).toBeUndefined()
    } finally {
      await dialog.cleanup()
    }
  })
})
