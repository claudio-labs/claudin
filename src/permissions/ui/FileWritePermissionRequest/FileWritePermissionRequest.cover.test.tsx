// Cover for FileWritePermissionRequest.tsx, written ahead of the
// slice-ownership refactor (.claudin/plans/sprightly-humming-aurora.md,
// "CompletionType"), which deletes the `completionType` it hands
// FilePermissionDialog. Nothing here passes or asserts on it: the suite pins
// the two faces of the Write dialog (Create file for a new path, Overwrite file
// with a diff against the file on disk), what each choice hands to onAllow /
// onReject (the input as FileWriteTool's schema parses it), and the IDE round
// trip, where content saved in the IDE replaces `content` through
// `ideDiffSupport.applyChanges` — for an existing file and for a new one.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness);
// the IDE is a fake MCP connection in `toolUseContext.options.mcpClients`.
// Not reachable without a crash: the re-throw of a read error other than
// ENOENT (in the render and in ideDiffSupport.getConfig) — the dialog has no
// error boundary of its own, so that path unmounts the whole tree; and
// applyChanges' `return input` for an empty edit list, which the IDE path never
// produces.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import * as React from 'react'

import { fakeIdeClient, type FakeIde } from 'src/permissions/ui/FilePermissionDialog/__testutils__/fakeIde.js'
import {
  type FakeConfirm,
  fakeToolUseConfirm,
  flat,
  KEY,
  makeToolUseContext,
  type MountedDialog,
  mountDialog,
  permissionContext,
  waitForAllow,
  waitForReject,
} from 'src/permissions/ui/FilePermissionDialog/__testutils__/fileDialogHarness.js'
import { FileWritePermissionRequest } from 'src/permissions/ui/FileWritePermissionRequest/FileWritePermissionRequest.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let workDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'write-request-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'write-request-work-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

async function mountWrite(
  fake: FakeConfirm,
  opts: { ide?: FakeIde; readyText?: string } = {},
): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext(opts.ide ? [opts.ide.connection] : [])
  return mountDialog(
    ({ onDone, onReject }) => (
      <FileWritePermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    ),
    {
      readyText: opts.readyText ?? 'Esc to cancel',
      toolPermissionContext: permissionContext({ workingDirs: [workDir] }),
    },
  )
}

describe('FileWritePermissionRequest — a new file', () => {
  test('asks to create it and shows the content', async () => {
    const file = join(workDir, 'fresh.md')
    const fake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'FRESH-CONTENT line' } })
    const dialog = await mountWrite(fake)
    try {
      await dialog.waitForText('FRESH-CONTENT')
      const text = flat(dialog.frame())
      expect(text).toContain('Create file')
      expect(text).toContain(relative(getCwd(), file))
      expect(text).toContain('Do you want to create fresh.md?')
      expect(text).not.toContain('Overwrite file')
    } finally {
      await dialog.cleanup()
    }
  })

  test('empty content shows a placeholder', async () => {
    const file = join(workDir, 'empty.txt')
    const fake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: '' } })
    const dialog = await mountWrite(fake)
    try {
      await dialog.waitForText('(No content)')
    } finally {
      await dialog.cleanup()
    }
  })

  test('Yes allows the parsed input', async () => {
    const file = join(workDir, 'yes.txt')
    const fake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'hi\n' } })
    const dialog = await mountWrite(fake)
    try {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, content: 'hi\n' })
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FileWritePermissionRequest — an existing file', () => {
  test('asks to overwrite it and shows a diff against the file on disk', async () => {
    const file = join(workDir, 'existing.txt')
    writeFileSync(file, 'line one\nOLD-LINE\n')
    const fake = fakeToolUseConfirm({
      tool: FileWriteTool,
      input: { file_path: file, content: 'line one\nNEW-LINE\n' },
    })
    const dialog = await mountWrite(fake)
    try {
      await dialog.waitForText('NEW-LINE')
      const text = flat(dialog.frame())
      expect(text).toContain('Overwrite file')
      expect(text).toContain('Do you want to overwrite existing.txt?')
      expect(text).toContain('OLD-LINE')
      expect(text).toContain('NEW-LINE')
    } finally {
      await dialog.cleanup()
    }
  })

  test('the session option switches to acceptEdits; No rejects', async () => {
    const file = join(workDir, 'choices.txt')
    writeFileSync(file, 'a\n')
    const accept = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'b\n' } })
    const dialog = await mountWrite(accept)
    try {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(accept, dialog)
      expect(call.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
    } finally {
      await dialog.cleanup()
    }

    const reject = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'b\n' } })
    const second = await mountWrite(reject)
    try {
      await second.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(reject, second)).toBeUndefined()
      expect(reject.allowed).toEqual([])
    } finally {
      await second.cleanup()
    }
  })
})

describe('FileWritePermissionRequest — a parent re-render', () => {
  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the dialog and its answer', async () => {
    const file = join(workDir, 'rerender.txt')
    writeFileSync(file, 'BEFORE-TEXT\n')
    const fake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'AFTER-TEXT\n' } })
    const dialog = await mountWrite(fake)
    try {
      await dialog.waitForText('AFTER-TEXT')
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(flat(dialog.frame())).toContain('Do you want to overwrite rerender.txt?')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, content: 'AFTER-TEXT\n' })
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FileWritePermissionRequest — the IDE diff', () => {
  test('content saved in the IDE replaces the content of an existing file', async () => {
    const file = join(workDir, 'ide-existing.txt')
    writeFileSync(file, 'old\n')
    const ide = fakeIdeClient({ saved: 'from the ide\n' })
    const fake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'proposed\n' } })
    const dialog = await mountWrite(fake, { ide, readyText: 'Opened changes in' })
    try {
      const call = await waitForAllow(fake, dialog)
      // The IDE's text comes back through a single-hunk patch; the final
      // newline the user saved must survive it.
      expect(call.input).toEqual({ file_path: file, content: 'from the ide\n' })
      expect(ide.calls[0]).toBe('openDiff')
    } finally {
      await dialog.cleanup()
      ide.release()
    }
  })

  test('a new file opens against empty contents', async () => {
    const file = join(workDir, 'ide-new.txt')
    const ide = fakeIdeClient({ saved: 'brand new\n' })
    const fake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: file, content: 'proposed\n' } })
    const dialog = await mountWrite(fake, { ide, readyText: 'Opened changes in' })
    try {
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, content: 'brand new\n' })
    } finally {
      await dialog.cleanup()
      ide.release()
    }
  })

  test('the final newline is written exactly as saved: added or removed in the IDE', async () => {
    const added = join(workDir, 'ide-newline-added.txt')
    writeFileSync(added, 'no newline on disk')
    const addIde = fakeIdeClient({ saved: 'saved with one\n' })
    const addFake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: added, content: 'proposed' } })
    const addDialog = await mountWrite(addFake, { ide: addIde, readyText: 'Opened changes in' })
    try {
      expect((await waitForAllow(addFake, addDialog)).input).toEqual({ file_path: added, content: 'saved with one\n' })
    } finally {
      await addDialog.cleanup()
      addIde.release()
    }

    const removed = join(workDir, 'ide-newline-removed.txt')
    writeFileSync(removed, 'newline on disk\n')
    const removeIde = fakeIdeClient({ saved: 'saved without one' })
    const removeFake = fakeToolUseConfirm({ tool: FileWriteTool, input: { file_path: removed, content: 'proposed\n' } })
    const removeDialog = await mountWrite(removeFake, { ide: removeIde, readyText: 'Opened changes in' })
    try {
      expect((await waitForAllow(removeFake, removeDialog)).input).toEqual({
        file_path: removed,
        content: 'saved without one',
      })
    } finally {
      await removeDialog.cleanup()
      removeIde.release()
    }
  })
})
