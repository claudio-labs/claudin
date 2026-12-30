// An image pasted with the feedback of the plan review ("Tell Claudin what to
// change"): which number it gets, and what reaches the model.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'

import { imagePasteIdsOf } from 'src/agent/messages/imagePasteIds.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import * as plans from 'src/agent/plans/plans.js'
import {
  BLUE,
  paste,
  RED,
} from 'src/permissions/ui/AskUserQuestionPermissionRequest/__testutils__/askDialogHarness.js'
import { ExitPlanModePermissionRequest } from 'src/permissions/ui/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.js'
import {
  fakeToolUseConfirm,
  KEY,
  mountDialog,
  waitForReject,
} from 'src/permissions/ui/FilePermissionDialog/__testutils__/fileDialogHarness.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { Message } from 'src/shared/types/message.js'
import { clearStoredImagePaths, getStoredImagePath, storeImage, takePasteId } from 'src/terminal/image/imageStore.js'
import { ExitPlanModeV2Tool } from 'src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'

const dir = mkdtempSync(join(tmpdir(), 'plan-images-'))
const blue = join(dir, 'blue.png')
writeFileSync(blue, Buffer.from(BLUE, 'base64'))

const spies = [spyOn(plans, 'getPlan'), spyOn(plans, 'getPlanFilePath')] as const
beforeAll(() => {
  spies[0].mockReturnValue('Paint the shed.')
  spies[1].mockReturnValue(join(dir, 'plan.md'))
})
beforeEach(() => clearStoredImagePaths())
afterAll(() => {
  for (const spy of spies) spy.mockRestore()
  clearStoredImagePaths()
  rmSync(dir, { recursive: true, force: true })
})

/** The plan review with the cursor on its feedback row. */
async function mountPlanReview(messages: Message[] = []) {
  const fake = fakeToolUseConfirm({ tool: ExitPlanModeV2Tool, input: {} })
  const dialog = await mountDialog(
    props => (
      <ExitPlanModePermissionRequest
        {...props}
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={{ messages } as never}
        verbose={false}
        workerBadge={undefined}
      />
    ),
    { readyText: 'Tell Claudin what to change' },
  )
  await dialog.press(KEY.down, KEY.down)
  return { fake, dialog }
}

describe('plan review — an image pasted with the feedback', () => {
  test("follows the conversation's, whose file stays as it was, and is sent with its number", async () => {
    const first = await storeImage({ id: takePasteId(1), type: 'image', content: RED, mediaType: 'image/png' })
    const { fake, dialog } = await mountPlanReview()
    try {
      await dialog.press(paste(blue))
      await dialog.waitForText('[Image #2]')
      await waitForCondition(() => existsSync(getStoredImagePath(2)!), { label: 'its own file' })
      expect(readFileSync(first!).toString('base64')).toBe(RED)

      await dialog.type('like this')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('like this')
      const [blocks] = fake.rejectedBlocks
      expect(blocks).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: BLUE } }])
      expect(imagePasteIdsOf(blocks, [])).toEqual([2])
    } finally {
      await dialog.cleanup()
    }
  })

  test('is sent once when Enter is pressed twice', async () => {
    const { fake, dialog } = await mountPlanReview()
    try {
      await dialog.press(paste(blue))
      await dialog.waitForText('[Image #1]')
      // The arrow between them only makes the two a key each, in one read.
      await dialog.press(`${KEY.enter}\x1B[D${KEY.enter}`)
      expect(await waitForReject(fake, dialog)).toBe('(See attached image)')
      expect(fake.rejected).toHaveLength(1)
      expect(dialog.doneCount()).toBe(1)
    } finally {
      await dialog.cleanup()
    }
  })

  test('a resumed conversation counts too, though its files are not in the store', async () => {
    const { dialog } = await mountPlanReview([createUserMessage({ content: 'look at [Image #4]', imagePasteIds: [4] })])
    try {
      await dialog.press(paste(blue))
      await dialog.waitForText('[Image #5]')
    } finally {
      await dialog.cleanup()
    }
  })
})
