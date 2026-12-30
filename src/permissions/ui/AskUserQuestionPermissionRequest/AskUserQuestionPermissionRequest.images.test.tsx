// Images pasted in the AskUserQuestion dialog, on Other and in an option's
// note: what is shown, what reaches the model, and which number each one gets.

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUserMessage } from 'src/agent/messages/messages.js'
import {
  type AskDialog,
  BLUE,
  KEY,
  mountAskDialog,
  paste,
  question,
  RED,
  waitForAllow,
} from 'src/permissions/ui/AskUserQuestionPermissionRequest/__testutils__/askDialogHarness.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import * as editor from 'src/shared/editor.js'
import * as imagePaste from 'src/terminal/image/imagePaste.js'
import * as imageResizer from 'src/terminal/image/imageResizer.js'
import { clearStoredImagePaths, getStoredImagePath, storeImage, takePasteId } from 'src/terminal/image/imageStore.js'
import * as promptEditor from 'src/terminal/input/promptEditor.js'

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
      await dialog.press(KEY.ctrlN)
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
        await dialog.waitForText('Add a note or an image…')
        expect(dialog.frame()).toContain('Enter or Esc to save the note')
        await dialog.press(...'like')
        await drop(dialog, red, 'like [Image #1]')
        await dialog.press(KEY.enter, KEY.enter)
        const call = await waitForAllow(dialog)
        expect(call.answers).toEqual({ [asked.question]: label })
        expect(call.annotations?.[asked.question]?.notes).toBe(`"${label}": like [Image #1: ${red}]`)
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
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": like [Image #2: ${blue}]` } })
      expect(sentImages(call.contentBlocks)).toEqual([BLUE])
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
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": [Image #1: ${red}] [Image #2: ${blue}]` } })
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
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": [Image #1: ${red}]` } })
      expect(sentImages(call.contentBlocks)).toEqual([RED, BLUE])
    } finally {
      await dialog.cleanup()
    }
  })

  test('a drop keeps the paths in it that are not an image', async () => {
    const text = join(dir, 'notes.txt')
    const missing = join(dir, 'missing.png')
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', ...'see')
      await drop(dialog, `${red} ${text} ${missing}`, 'see [Image #1]')
      await dialog.press(KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": see [Image #1: ${red}] ${text} ${missing}` } })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      await dialog.cleanup()
    }
  })

  test('a drop keeps the space the terminal types after it', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', paste(`${red} `), ...'lo', KEY.enter)
      await dialog.waitForText('⎿ [Image #1] lo')
    } finally {
      await dialog.cleanup()
    }
  })

  test('the external editor leaves the cursor at the end, where typing goes on', async () => {
    const spies = [
      spyOn(editor, 'getExternalEditor').mockReturnValue('vim'),
      spyOn(promptEditor, 'editPromptInEditor').mockImplementation(text => ({ content: `see ${text} here` })),
    ]
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press('\x18', '\x05')
      await dialog.waitForText('see [Image #1] here')
      await dialog.press('!')
      await dialog.waitForText('see [Image #1] here!')
    } finally {
      for (const spy of spies) spy.mockRestore()
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — an image in a note that is still being read', () => {
  /** Holds back every read, of the clipboard and of a file, until it is given its image. */
  function holdReads() {
    const { promise, resolve } = Promise.withResolvers<{ base64: string; mediaType: string; path: string } | null>()
    const spies = [
      spyOn(imagePaste, 'getImageFromClipboard').mockReturnValue(promise),
      spyOn(imagePaste, 'tryReadImageFromPath').mockReturnValue(promise),
    ]
    return { land: resolve, restore: () => spies.forEach(spy => spy.mockRestore()) }
  }
  const RED_FILE = { base64: RED, mediaType: 'image/png', path: red }

  test('is waited for by the answer, not by the note, in a dialog that says so and stays up', async () => {
    const reads = holdReads()
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', 'x', KEY.ctrlV, KEY.enter)
      await dialog.waitForText('⎿ x [Image #1]')
      await dialog.press(KEY.enter)
      await dialog.waitForText('Reading pasted images before sending…')
      expect(dialog.frame()).toContain('Esc to cancel')
      expect(dialog.allowed).toEqual([])
      reads.land(RED_FILE)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'Alpha' })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      reads.restore()
      await dialog.cleanup()
    }
  })

  test('is sent once, with the last answer given meanwhile', async () => {
    const reads = holdReads()
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', KEY.ctrlV, KEY.enter)
      await dialog.waitForText('⎿ [Image #1]')
      await dialog.press(KEY.enter)
      await dialog.waitForText('Reading pasted images before sending…')
      await dialog.press(KEY.down, KEY.enter)
      reads.land(RED_FILE)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'Beta' })
      expect(dialog.allowed).toHaveLength(1)
      expect(dialog.doneCount()).toBe(1)
    } finally {
      reads.restore()
      await dialog.cleanup()
    }
  })

  // The dialog must not close under someone typing: the next keys would go to
  // the one behind it, and could approve a command.
  for (const [what, asked, keys] of [
    ['a note is opened', [question()], ['n']],
    ['a note is opened in a question with previews', [PREVIEWED], ['n']],
    ['an arrow is pressed', [question()], [KEY.down]],
    ['an arrow is pressed in a question with previews', [PREVIEWED], [KEY.down]],
    ['text is typed on Other', [question()], [KEY.down, KEY.down, 'x']],
    ['an arrow is pressed in the review', [question(), SECOND], [KEY.down]],
    ['the question before is opened from the review', [question(), SECOND], [KEY.left]],
  ] as const) {
    test(`takes the answer back, and is not sent, once ${what}`, async () => {
      const reads = holdReads()
      const dialog = await mountAskDialog([...asked])
      try {
        await dialog.press('n', KEY.ctrlV, KEY.enter, KEY.enter)
        if (asked.length > 1) {
          await dialog.waitForText('Which two?')
          await dialog.press(KEY.enter)
          await dialog.waitForText('Review your answers')
          await dialog.press(KEY.enter)
        }
        await dialog.waitForText('Reading pasted images before sending…')
        await dialog.press(...keys)
        expect(dialog.frame()).not.toContain('Reading pasted images')
        reads.land(RED_FILE)
        await Bun.sleep(50)
        expect(dialog.allowed).toEqual([])
        expect(dialog.doneCount()).toBe(0)
      } finally {
        reads.restore()
        await dialog.cleanup()
      }
    })
  }

  test('is sent with what was typed since, by another Enter', async () => {
    const reads = holdReads()
    const dialog = await mountAskDialog([PREVIEWED])
    try {
      await dialog.press('n', KEY.ctrlV, KEY.enter, KEY.enter)
      await dialog.waitForText('Reading pasted images before sending…')
      await dialog.press('n', ' ', '2')
      reads.land(RED_FILE)
      await dialog.press('x', KEY.enter)
      // That only saved the note.
      await Bun.sleep(50)
      expect(dialog.allowed).toEqual([])
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations?.['Which layout?']?.notes).toBe(`"Grid": [Image #1: ${red}] 2x`)
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      reads.restore()
      await dialog.cleanup()
    }
  })

  test('leaves alone the note written meanwhile on another option', async () => {
    const reads = holdReads()
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.pressEscape()
      await dialog.press(KEY.down, 'n', ...'no blue')
      reads.land(RED_FILE)
      await dialog.press('!', KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'Beta' })
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": [Image #1: ${red}]\n"Beta": no blue!` } })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      reads.restore()
      await dialog.cleanup()
    }
  })

  test('leaves no marker behind when there was none, in a closed note either', async () => {
    const reads = holdReads()
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', ...'like', KEY.ctrlV, KEY.enter)
      await dialog.waitForText('⎿ like [Image #1]')
      reads.land(null)
      await waitForCondition(() => !dialog.frame().includes('[Image'), { label: 'the marker gone' })
      // Nor in one still open, which goes on as if nothing had been pasted.
      await dialog.press('n', KEY.ctrlV, 's', KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: '"Alpha": likes' } })
      expect(call.contentBlocks).toBeUndefined()
    } finally {
      reads.restore()
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — an answer with no image', () => {
  test('goes even if more keys come with its Enter', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press(`${KEY.enter}${KEY.down}n`)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'Alpha' })
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — an answer whose images cannot be sent', () => {
  test('leaves the dialog as it was, to send it again', async () => {
    const convert = spyOn(imageResizer, 'maybeResizeAndDownsampleImageBlock').mockImplementationOnce(async () => {
      await Bun.sleep(200)
      throw new Error('no room')
    })
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.enter, KEY.down, KEY.enter)
      await dialog.waitForText('Reading pasted images before sending…')
      await waitForCondition(() => !dialog.frame().includes('before sending…'), { label: 'the wait over' })
      expect(dialog.allowed).toEqual([])
      await dialog.press(KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.answers).toEqual({ 'Which one?': 'Beta' })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      convert.mockRestore()
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — the cursor in a note with an image', () => {
  test('is not left inside its marker by an arrow, where the next key would break it', async () => {
    const dialog = await mountAskDialog([PREVIEWED])
    try {
      await dialog.press('n', paste('add charts too'))
      await drop(dialog, red, 'add charts too [Image #1]')
      await dialog.press(paste(' and keep to the patterns we have, with the key under it'))
      // The column it was in is in the middle of the marker, one line up.
      await dialog.press(KEY.up, '!', KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations?.['Which layout?']?.notes).toMatch(/^"Grid": add charts too (?:!\[Image #1: \S+\]|\[Image #1: \S+\]!) and keep/)
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — the cursor when no image is found', () => {
  const missing = join(dir, 'missing.png')
  for (const [when, before, after, note] of [
    ['its marker was deleted', [...'hello', KEY.ctrlV, KEY.backspace, ...'wor'], [...'ld'], 'hello world'],
    ['it had moved before the marker', [...'ab', KEY.ctrlV, KEY.left, KEY.left, KEY.left], ['c'], 'acb'],
    ['the note was closed and opened again', [paste(missing), KEY.enter, 'n'], ['!'], `${missing}!`],
    ['a space follows it', [paste('the button is red'), ...Array(7).fill(KEY.left), KEY.ctrlV], ['X'], 'the buttonX is red'],
    ['it was between the space and the marker', [...'abcd', KEY.left, KEY.left, KEY.ctrlV, KEY.left], ['X'], 'abXcd'],
  ] as const) {
    test(`stays in its place: ${when}`, async () => {
      const read = Promise.withResolvers<null>()
      const spies = [
        spyOn(imagePaste, 'getImageFromClipboard').mockReturnValue(read.promise),
        spyOn(imagePaste, 'tryReadImageFromPath').mockReturnValue(read.promise),
      ]
      const dialog = await mountAskDialog([question()])
      try {
        await dialog.press('n', ...before)
        read.resolve(null)
        await waitForCondition(() => !dialog.frame().includes('[Image'), { label: 'the marker gone' })
        await dialog.press(...after, KEY.enter, KEY.enter)
        const call = await waitForAllow(dialog)
        expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": ${note}` } })
      } finally {
        for (const spy of spies) spy.mockRestore()
        await dialog.cleanup()
      }
    })
  }
})

describe('AskUserQuestion dialog — a marker with no image behind it', () => {
  test('leaves the cursor where it was when the text after it names an image', async () => {
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockResolvedValue(null)
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', ...'look at')
      await drop(dialog, red, 'look at [Image #1]')
      await dialog.press(KEY.ctrlA, ...Array(4).fill(KEY.right), KEY.ctrlV)
      await waitForCondition(() => clipboard.mock.calls.length === 1 && !dialog.frame().includes('[Image #2]'), { label: 'the marker gone' })
      await dialog.press('X')
      await dialog.waitForText('Note on "Alpha": lookX at [Image #1]')
    } finally {
      clipboard.mockRestore()
      await dialog.cleanup()
    }
  })

  test('takes nothing from the marker of the image after it', async () => {
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockResolvedValue(null)
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n')
      await drop(dialog, red, '[Image #1]')
      await dialog.press(KEY.ctrlA, KEY.ctrlV)
      await waitForCondition(() => clipboard.mock.calls.length === 1 && !dialog.frame().includes('[Image #2]'), { label: 'the marker gone' })
      await dialog.press(...'see ', KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": see [Image #1: ${red}]` } })
      expect(sentImages(call.contentBlocks)).toEqual([RED])
    } finally {
      clipboard.mockRestore()
      await dialog.cleanup()
    }
  })

  test('does not come back with a key pressed as it goes', async () => {
    const read = Promise.withResolvers<null>()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockReturnValue(read.promise)
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', ...'like', KEY.ctrlV)
      await dialog.waitForText('like [Image #1]')
      read.resolve(null)
      await dialog.press('s')
      await dialog.waitForText('Note on "Alpha": likes')
      await dialog.press('!', KEY.enter)
      await dialog.waitForText('⎿ likes!')
    } finally {
      clipboard.mockRestore()
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — a dialog image never takes a number in use', () => {
  for (const [place, keys] of [['on Other', TO_OTHER], ['in a note', ['n']]] as const) {
    test(`${place}: it follows the conversation's, whose file stays as it was`, async () => {
      const first = await storeImage({ id: takePasteId(1), type: 'image', content: RED, mediaType: 'image/png' })
      const dialog = await mountAskDialog([question()])
      try {
        await dialog.press(...keys)
        await drop(dialog, blue, '[Image #2]')
        await waitForCondition(() => existsSync(getStoredImagePath(2)!), { label: 'its own file' })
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

  test('is there at once for the keys that come with it', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', `${paste('like this')} one${KEY.enter}`)
      await dialog.waitForText('⎿ like this one')
    } finally {
      await dialog.cleanup()
    }
  })

  test('stays text when it is only the name of an image', async () => {
    const read = spyOn(imagePaste, 'tryReadImageFromPath')
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', ...'use ', paste('assets/hero.png'), KEY.enter)
      await dialog.waitForText('⎿ use assets/hero.png')
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      await dialog.cleanup()
    }
  })

  test('stays text when it is the path of an image that cannot be read, with the cursor after it', async () => {
    const missing = join(dir, 'missing.png')
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press('n', paste(missing))
      // However long the path is, and wherever it wraps.
      await waitForCondition(() => dialog.frame().replace(/\s/g, '').includes(missing), { label: 'the path back' })
      await dialog.press('!', KEY.enter, KEY.enter)
      const call = await waitForAllow(dialog)
      expect(call.annotations).toEqual({ 'Which one?': { notes: `"Alpha": ${missing}!` } })
      expect(call.contentBlocks).toBeUndefined()
    } finally {
      await dialog.cleanup()
    }
  })
})
