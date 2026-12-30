// Images pasted on Other in the AskUserQuestion dialog: what is shown, what
// reaches the model, and which number each one gets.

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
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
import { clearStoredImagePaths, storeImage } from 'src/terminal/image/imageStore.js'

// 1x1 PNGs, small enough to be sent byte for byte.
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const BLUE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const dir = mkdtempSync(join(tmpdir(), 'ask-images-'))
const red = join(dir, 'red.png')
const blue = join(dir, 'blue.png')
writeFileSync(red, Buffer.from(RED, 'base64'))
writeFileSync(blue, Buffer.from(BLUE, 'base64'))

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

  test('goes along with "Chat about this"', async () => {
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press(...TO_OTHER)
      await drop(dialog, red, '[Image #1]')
      await dialog.press('\x0E')
      await dialog.waitForText('❯ 4. Chat about this')
      await dialog.press(KEY.enter)
      await waitForCondition(() => dialog.rejected.length === 1, { label: 'onReject' })
      expect(sentImages(dialog.rejectedBlocks[0])).toEqual([RED])
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('AskUserQuestion dialog — a dialog image never takes a number in use', () => {
  test("it follows the conversation's, whose file stays as it was", async () => {
    const first = await storeImage({ id: 1, type: 'image', content: RED, mediaType: 'image/png' })
    const dialog = await mountAskDialog([question()])
    try {
      await dialog.press(...TO_OTHER)
      await drop(dialog, blue, '[Image #2]')
      // Long enough for a write to #1 to have landed.
      await Bun.sleep(50)
      expect(readFileSync(first!).toString('base64')).toBe(RED)
    } finally {
      await dialog.cleanup()
    }
  })

  test('a resumed conversation counts too, though its files are not in the store', async () => {
    const messages = [createUserMessage({ content: 'look at [Image #4]', imagePasteIds: [4] })]
    const dialog = await mountAskDialog([question()], { messages })
    try {
      await dialog.press(...TO_OTHER)
      await drop(dialog, red, '[Image #5]')
    } finally {
      await dialog.cleanup()
    }
  })
})
