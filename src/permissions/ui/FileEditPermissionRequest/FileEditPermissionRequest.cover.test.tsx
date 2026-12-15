// Cover for FileEditPermissionRequest.tsx, written ahead of the
// slice-ownership refactor (.claudin/plans/sprightly-humming-aurora.md,
// "CompletionType"), which deletes the `completionType` it hands
// FilePermissionDialog. Nothing here passes or asserts on it: the suite pins
// what the Edit dialog shows (title, the path relative to the cwd, the question
// naming the file, the diff of old_string → new_string), what each choice hands
// to onAllow / onReject (the input as FileEditTool's schema parses it), and the
// IDE round trip, where an edit saved or rejected in the IDE comes back through
// `ideDiffSupport.applyChanges`.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness);
// the IDE is a fake MCP connection in `toolUseContext.options.mcpClients`.
// Not reachable: applyChanges' `return input` for an empty edit list — the IDE
// path always hands it at least the one edit the dialog opened with.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import * as React from 'react'

import { FileEditPermissionRequest } from 'src/permissions/ui/FileEditPermissionRequest/FileEditPermissionRequest.js'
import { type FakeIde, fakeIdeClient } from 'src/permissions/ui/FilePermissionDialog/__testutils__/fakeIde.js'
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
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let workDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'edit-request-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'edit-request-work-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

function editFile(name: string, content: string): string {
  const path = join(workDir, name)
  writeFileSync(path, content)
  return path
}

async function mountEdit(
  fake: FakeConfirm,
  opts: { ide?: FakeIde; readyText?: string; workerBadge?: { name: string; color: string } } = {},
): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext(opts.ide ? [opts.ide.connection] : [])
  return mountDialog(
    ({ onDone, onReject }) => (
      <FileEditPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={opts.workerBadge}
      />
    ),
    {
      readyText: opts.readyText ?? 'Esc to cancel',
      toolPermissionContext: permissionContext({ workingDirs: [workDir] }),
    },
  )
}

describe('FileEditPermissionRequest — what it shows', () => {
  test('the title, the path relative to the cwd, the question and the diff', async () => {
    const file = editFile('greet.ts', 'const greeting = "hello"\nexport { greeting }\n')
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: '"hello"', new_string: '"howdy"' },
    })
    const dialog = await mountEdit(fake, { workerBadge: { name: 'editor', color: 'green' } })
    try {
      await dialog.waitForText('howdy')
      const text = flat(dialog.frame())
      expect(text).toContain('Edit file')
      expect(text).toContain(relative(getCwd(), file))
      expect(text).toContain('@editor')
      expect(text).toContain('Do you want to make this edit to greet.ts?')
      expect(text).toContain('"hello"')
      expect(text).toContain('"howdy"')
      expect(text).toContain('Yes, allow all edits during this session')
      expect(text.indexOf('"howdy"')).toBeLessThan(text.indexOf('Do you want to make this edit to'))
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FileEditPermissionRequest — a parent re-render', () => {
  // The component is React-Compiler output: a re-render with equal props reads
  // every memo slot back instead of recomputing, which is where a hand edit to
  // its `$[n]` bookkeeping shows up.
  test('re-rendering with the same props keeps the dialog and its answer', async () => {
    const file = editFile('rerender.ts', 'value = "before"\n')
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: '"before"', new_string: '"after"', replace_all: true },
    })
    const dialog = await mountEdit(fake)
    try {
      await dialog.waitForText('"after"')
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(flat(dialog.frame())).toContain('Do you want to make this edit to rerender.ts?')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, old_string: '"before"', new_string: '"after"', replace_all: true })
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FileEditPermissionRequest — choices', () => {
  test('Yes allows the input as the schema parses it', async () => {
    const file = editFile('yes.ts', 'a = 1\n')
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'a = 1', new_string: 'a = 2' },
    })
    const dialog = await mountEdit(fake)
    try {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, old_string: 'a = 1', new_string: 'a = 2' })
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    } finally {
      await dialog.cleanup()
    }
  })

  test('replace_all survives the parse', async () => {
    const file = editFile('all.ts', 'x x x\n')
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'x', new_string: 'y', replace_all: true },
    })
    const dialog = await mountEdit(fake)
    try {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toMatchObject({ replace_all: true })
    } finally {
      await dialog.cleanup()
    }
  })

  test('the session option switches to acceptEdits', async () => {
    const file = editFile('session.ts', 'a = 1\n')
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'a = 1', new_string: 'a = 2' },
    })
    const dialog = await mountEdit(fake)
    try {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
    } finally {
      await dialog.cleanup()
    }
  })

  test('No with feedback rejects with that feedback', async () => {
    const file = editFile('no.ts', 'a = 1\n')
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'a = 1', new_string: 'a = 2' },
    })
    const dialog = await mountEdit(fake)
    try {
      await dialog.press(KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('and tell Claude what to do differently')
      await dialog.type('keep a = 1')
      await dialog.waitForText('keep a = 1')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('keep a = 1')
      expect(dialog.rejectPropCount()).toBe(1)
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FileEditPermissionRequest — the IDE diff', () => {
  let held: FakeIde | undefined
  afterAll(() => held?.release())

  test('opens the diff in the IDE and offers the choices in the terminal', async () => {
    const file = editFile('ide.ts', 'a = 1\n')
    held = fakeIdeClient({ hold: true })
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'a = 1', new_string: 'a = 2' },
    })
    const dialog = await mountEdit(fake, { ide: held, readyText: 'Opened changes in' })
    try {
      expect(flat(dialog.frame())).toContain('Opened changes in TestIDE ⧉')
      expect(held.calls).toContain('openDiff')
    } finally {
      await dialog.cleanup()
      held.release()
    }
  })

  test('an edit saved in the IDE replaces old_string/new_string with what the IDE saved', async () => {
    const file = editFile('ide-save.ts', 'a = 1\nb = 2\n')
    const ide = fakeIdeClient({ saved: 'a = 1\nb = 3\n' })
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'b = 2', new_string: 'b = 20' },
    })
    const dialog = await mountEdit(fake, { ide, readyText: 'Opened changes in' })
    try {
      const call = await waitForAllow(fake, dialog)
      // The IDE hands back the whole buffer and the Edit carries one pair, so
      // the pair is the whole file — final newline included on both sides.
      expect(call.input).toEqual({
        file_path: file,
        old_string: 'a = 1\nb = 2\n',
        new_string: 'a = 1\nb = 3\n',
        replace_all: false,
      })
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    } finally {
      await dialog.cleanup()
      ide.release()
    }
  })

  test('a final newline added in the IDE reaches the edit', async () => {
    const file = editFile('ide-newline.ts', 'a = 1')
    const ide = fakeIdeClient({ saved: 'a = 2\n' })
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'a = 1', new_string: 'a = 2' },
    })
    const dialog = await mountEdit(fake, { ide, readyText: 'Opened changes in' })
    try {
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, old_string: 'a = 1', new_string: 'a = 2\n', replace_all: false })
    } finally {
      await dialog.cleanup()
      ide.release()
    }
  })

  test('a diff rejected in the IDE rejects the tool use and closes the tab', async () => {
    const file = editFile('ide-reject.ts', 'a = 1\n')
    const ide = fakeIdeClient({ rejected: true })
    const fake = fakeToolUseConfirm({
      tool: FileEditTool,
      input: { file_path: file, old_string: 'a = 1', new_string: 'a = 2' },
    })
    const dialog = await mountEdit(fake, { ide, readyText: 'Opened changes in' })
    try {
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      await waitForCondition(() => ide.calls.includes('close_tab'), { label: 'close_tab RPC' })
    } finally {
      await dialog.cleanup()
      ide.release()
    }
  })
})
