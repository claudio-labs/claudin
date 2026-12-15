// Cover for NotebookEditPermissionRequest.tsx, written ahead of the
// slice-ownership refactor (.claudin/plans/sprightly-humming-aurora.md,
// "CompletionType"), which deletes the `completionType` it hands
// FilePermissionDialog. Nothing here passes or asserts on it: the suite pins
// the question per edit mode (replace / insert / delete), the cell diff it
// shows (relative path, or the full one when verbose), what onAllow receives
// (the input as NotebookEditTool's schema parses it), and the fallback for an
// input the schema rejects, which renders against an empty notebook.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness).
// Not observed: the `languageName` it derives from cell_type, which only feeds
// the logging event the refactor removes; and the logError on a rejected input,
// whose in-memory record depends on the ambient provider and privacy level.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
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
import { NotebookEditPermissionRequest } from 'src/permissions/ui/NotebookEditPermissionRequest/NotebookEditPermissionRequest.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { NotebookEditTool } from 'src/tools/NotebookEditTool/NotebookEditTool.js'

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let workDir = ''
let notebook = ''

const NOTEBOOK = {
  cells: [
    { cell_type: 'code', id: 'aa11', source: 'print("OLD-CELL")\n', metadata: {}, outputs: [], execution_count: null },
    { cell_type: 'markdown', id: 'bb22', source: ['# Heading\n', 'MD-BODY'], metadata: {} },
  ],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
}

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-request-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-request-work-')))
  notebook = join(workDir, 'analysis.ipynb')
  writeFileSync(notebook, JSON.stringify(NOTEBOOK))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

async function mountNotebook(fake: FakeConfirm, verbose = false): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext()
  return mountDialog(
    ({ onDone, onReject }) => (
      <NotebookEditPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={verbose}
        workerBadge={undefined}
      />
    ),
    { readyText: 'Esc to cancel', toolPermissionContext: permissionContext({ workingDirs: [workDir] }) },
  )
}

describe('NotebookEditPermissionRequest — the question and the diff', () => {
  test('a replace asks to make this edit and diffs the cell', async () => {
    const fake = fakeToolUseConfirm({
      tool: NotebookEditTool,
      input: { notebook_path: notebook, cell_id: 'aa11', new_source: 'print("NEW-CELL")\n', edit_mode: 'replace' },
    })
    const dialog = await mountNotebook(fake)
    try {
      await dialog.waitForText('NEW-CELL')
      const text = flat(dialog.frame())
      expect(text).toContain('Edit notebook')
      expect(text).toContain('Do you want to make this edit to analysis.ipynb?')
      expect(text).toContain(relative(getCwd(), notebook))
      expect(text).toContain('Replace cell contents for cell aa11')
      expect(text).toContain('OLD-CELL')
    } finally {
      await dialog.cleanup()
    }
  })

  test('no edit mode reads as a replace', async () => {
    const fake = fakeToolUseConfirm({
      tool: NotebookEditTool,
      input: { notebook_path: notebook, cell_id: 'aa11', new_source: 'x = 1' },
    })
    const dialog = await mountNotebook(fake)
    try {
      expect(flat(dialog.frame())).toContain('Do you want to make this edit to analysis.ipynb?')
    } finally {
      await dialog.cleanup()
    }
  })

  test('an insert asks to insert this cell, and names the markdown cell type', async () => {
    const fake = fakeToolUseConfirm({
      tool: NotebookEditTool,
      input: {
        notebook_path: notebook,
        cell_id: 'bb22',
        new_source: 'INSERTED-MD',
        cell_type: 'markdown',
        edit_mode: 'insert',
      },
    })
    const dialog = await mountNotebook(fake)
    try {
      await dialog.waitForText('INSERTED-MD')
      const text = flat(dialog.frame())
      expect(text).toContain('Do you want to insert this cell into analysis.ipynb?')
      expect(text).toContain('Insert new cell for cell bb22 (markdown)')
    } finally {
      await dialog.cleanup()
    }
  })

  test('a delete asks to delete this cell and shows what goes', async () => {
    const fake = fakeToolUseConfirm({
      tool: NotebookEditTool,
      input: { notebook_path: notebook, cell_id: 'aa11', new_source: '', edit_mode: 'delete' },
    })
    const dialog = await mountNotebook(fake)
    try {
      await dialog.waitForText('OLD-CELL')
      const text = flat(dialog.frame())
      expect(text).toContain('Do you want to delete this cell from analysis.ipynb?')
      expect(text).toContain('Delete cell for cell aa11')
    } finally {
      await dialog.cleanup()
    }
  })

  test('verbose shows the full notebook path', async () => {
    const fake = fakeToolUseConfirm({
      tool: NotebookEditTool,
      input: { notebook_path: notebook, cell_id: 'aa11', new_source: 'y = 2' },
    })
    const dialog = await mountNotebook(fake, true)
    try {
      await dialog.waitForText('Replace cell contents')
      const text = flat(dialog.frame())
      expect(text).toContain(notebook)
      // The relative form is a longer string that also holds the full path, so
      // its absence is what tells the two apart.
      expect(text).not.toContain(relative(getCwd(), notebook))
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('NotebookEditPermissionRequest — a parent re-render', () => {
  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the dialog and its answer', async () => {
    const input = { notebook_path: notebook, cell_id: 'aa11', new_source: 'print("AGAIN")\n', edit_mode: 'insert' }
    const fake = fakeToolUseConfirm({ tool: NotebookEditTool, input })
    const dialog = await mountNotebook(fake)
    try {
      await dialog.waitForText('AGAIN')
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(flat(dialog.frame())).toContain('Do you want to insert this cell into analysis.ipynb?')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual(input)
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('NotebookEditPermissionRequest — choices', () => {
  test('Yes allows the parsed input', async () => {
    const input = { notebook_path: notebook, cell_id: 'aa11', new_source: 'z = 3', cell_type: 'code', edit_mode: 'replace' }
    const fake = fakeToolUseConfirm({ tool: NotebookEditTool, input })
    const dialog = await mountNotebook(fake)
    try {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual(input)
      expect(call.updates).toEqual([])
    } finally {
      await dialog.cleanup()
    }
  })

  test('No rejects', async () => {
    const fake = fakeToolUseConfirm({
      tool: NotebookEditTool,
      input: { notebook_path: notebook, cell_id: 'aa11', new_source: 'w = 4' },
    })
    const dialog = await mountNotebook(fake)
    try {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(dialog.rejectPropCount()).toBe(1)
    } finally {
      await dialog.cleanup()
    }
  })

  test('an input the schema rejects stands in as an empty edit', async () => {
    const fake = fakeToolUseConfirm({ tool: NotebookEditTool, input: { notebook_path: 42, bogus: true } })
    const dialog = await mountNotebook(fake)
    try {
      expect(flat(dialog.frame())).toContain('Do you want to make this edit to ?')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ notebook_path: '', new_source: '', cell_id: '' })
    } finally {
      await dialog.cleanup()
    }
  })
})
