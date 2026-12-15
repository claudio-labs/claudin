// Cover for FilesystemPermissionRequest.tsx, written ahead of the
// slice-ownership refactor (.claudin/plans/sprightly-humming-aurora.md,
// "CompletionType"), which deletes the `completionType` it hands
// FilePermissionDialog. Nothing here passes or asserts on it: the suite pins
// how the dialog for Read / Grep / Glob picks its face from the tool (Read file
// for a read-only tool, Edit file otherwise; the session option worded for a
// read or a write), the `<name>(<tool use message>)` content line, that onAllow
// gets the raw input back unparsed, and the fallback to the generic dialog when
// the tool has no path — no `getPath`, or a `getPath` that throws.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness).
// The read-only path uses the real FileReadTool; the write path needs a tool
// that routes here and is not read-only, which no built-in is, so it is a
// minimal fake carrying only the four methods the component calls.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import * as React from 'react'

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
import { FilesystemPermissionRequest } from 'src/permissions/ui/FilesystemPermissionRequest/FilesystemPermissionRequest.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let workDir = ''
let outsideDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'fs-request-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'fs-request-work-')))
  outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'fs-request-outside-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
  rmSync(outsideDir, { recursive: true, force: true })
})

/** A tool that routes here but writes: only what the component calls. */
function writingTool(getPath?: (input: { target: string }) => string) {
  return {
    name: 'Scribble',
    ...(getPath ? { getPath } : {}),
    userFacingName: () => 'Scribble',
    isReadOnly: () => false,
    renderToolUseMessage: (input: { target: string }) => `target: ${input.target}`,
  }
}

async function mountFs(fake: FakeConfirm, readyText = 'Esc to cancel'): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext()
  return mountDialog(
    ({ onDone, onReject }) => (
      <FilesystemPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    ),
    { readyText, toolPermissionContext: permissionContext({ workingDirs: [workDir] }) },
  )
}

describe('FilesystemPermissionRequest — a read-only tool', () => {
  test('shows Read file, the tool use line and the read session option', async () => {
    const file = join(outsideDir, 'notes.txt')
    writeFileSync(file, 'hello\n')
    const fake = fakeToolUseConfirm({ tool: FileReadTool, input: { file_path: file } })
    const dialog = await mountFs(fake)
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Read file')
      expect(text).toContain(`Read(${file})`)
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain(`Yes, allow reading from ${basename(outsideDir)}/ during this session`)
    } finally {
      await dialog.cleanup()
    }
  })

  test('Yes hands back the raw input; the session option adds a Read rule', async () => {
    const file = join(outsideDir, 'raw.txt')
    writeFileSync(file, 'x\n')
    const input = { file_path: file, offset: 3 }
    const once = fakeToolUseConfirm({ tool: FileReadTool, input })
    const first = await mountFs(once)
    try {
      await first.press(KEY.enter)
      const call = await waitForAllow(once, first)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual([])
    } finally {
      await first.cleanup()
    }

    const session = fakeToolUseConfirm({ tool: FileReadTool, input })
    const second = await mountFs(session)
    try {
      await second.press(KEY.down, KEY.enter)
      const call = await waitForAllow(session, second)
      expect(call.updates).toHaveLength(1)
      expect(call.updates[0]).toMatchObject({ type: 'addRules', behavior: 'allow', destination: 'session' })
    } finally {
      await second.cleanup()
    }
  })

  test('a read through a symlink shows no symlink warning', async () => {
    const target = join(outsideDir, 'real.txt')
    writeFileSync(target, 'x\n')
    const link = join(workDir, 'alias.txt')
    symlinkSync(target, link)
    const fake = fakeToolUseConfirm({ tool: FileReadTool, input: { file_path: link } })
    const dialog = await mountFs(fake)
    try {
      expect(flat(dialog.frame())).not.toContain('Symlink target')
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FilesystemPermissionRequest — a tool that writes', () => {
  test('shows Edit file, and the write session option for that directory', async () => {
    const target = join(workDir, 'scribble.txt')
    const fake = fakeToolUseConfirm({ tool: writingTool(input => input.target), input: { target } })
    const dialog = await mountFs(fake)
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Edit file')
      expect(text).not.toContain('Read file')
      expect(text).toContain(`Scribble(target: ${target})`)
      expect(text).toContain('Yes, allow all edits during this session')
    } finally {
      await dialog.cleanup()
    }
  })

  test('the session option for a write switches to acceptEdits; No rejects', async () => {
    const target = join(workDir, 'scribble2.txt')
    const accept = fakeToolUseConfirm({ tool: writingTool(input => input.target), input: { target } })
    const dialog = await mountFs(accept)
    try {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(accept, dialog)
      expect(call.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
    } finally {
      await dialog.cleanup()
    }

    const reject = fakeToolUseConfirm({ tool: writingTool(input => input.target), input: { target } })
    const second = await mountFs(reject)
    try {
      await second.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(reject, second)).toBeUndefined()
      expect(second.doneCount()).toBe(1)
      expect(second.rejectPropCount()).toBe(1)
    } finally {
      await second.cleanup()
    }
  })
})

describe('FilesystemPermissionRequest — a parent re-render', () => {
  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the file dialog and its answer', async () => {
    const target = join(workDir, 'again.txt')
    const input = { target }
    const fake = fakeToolUseConfirm({ tool: writingTool(i => i.target), input })
    const dialog = await mountFs(fake)
    try {
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(flat(dialog.frame())).toContain(`Scribble(target: ${target})`)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
    } finally {
      await dialog.cleanup()
    }
  })

  test('re-rendering the fallback with the same props keeps it', async () => {
    const fake = fakeToolUseConfirm({ tool: writingTool(), input: { target: 'z' } })
    const dialog = await mountFs(fake)
    try {
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(flat(dialog.frame())).toContain('Scribble(target: z)')
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FilesystemPermissionRequest — no path', () => {
  // The fallback dialog is the generic one: its own "don't ask again" option
  // and none of the file dialog's wording.
  test('a tool without getPath gets the generic dialog', async () => {
    const fake = fakeToolUseConfirm({ tool: writingTool(), input: { target: 'x' } })
    const dialog = await mountFs(fake, 'Esc to cancel')
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Scribble(target: x)')
      expect(text).not.toContain('Edit file')
      expect(text).not.toContain('allow all edits')
    } finally {
      await dialog.cleanup()
    }
  })

  test('a getPath that throws gets the generic dialog too', async () => {
    const fake = fakeToolUseConfirm({
      tool: writingTool(() => {
        throw new Error('no path for this input')
      }),
      input: { target: 'y' },
    })
    const dialog = await mountFs(fake, 'Esc to cancel')
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Scribble(target: y)')
      expect(text).not.toContain('Edit file')
    } finally {
      await dialog.cleanup()
    }
  })
})
