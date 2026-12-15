// Cover for SedEditPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which deletes the `completionType` it hands FilePermissionDialog. Nothing
// here passes or asserts on it: the suite pins how a `sed -i` Bash command is
// shown as a file edit — the diff of the substitution against the file on disk
// (CRLF read as LF), the two no-change messages (pattern did not match, file
// does not exist) — and that onAllow receives BashTool's parsed input with the
// simulated edit attached, so the tool writes exactly what the dialog showed.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness).
// The SedEditInfo comes from the real parser (parseSedEditCommand), as
// BashPermissionRequest builds it. Not reachable without a crash: the re-throw
// of a read error other than ENOENT, which leaves the Suspense boundary with
// nothing to render.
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
import { SedEditPermissionRequest } from 'src/permissions/ui/SedEditPermissionRequest/SedEditPermissionRequest.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { parseSedEditCommand, type SedEditInfo } from 'src/tools/BashTool/sedEditParser.js'

const SED_BADGE = { name: 'sedder', color: 'red' }
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let workDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'sed-request-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'sed-request-work-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

function sed(command: string): { fake: FakeConfirm; sedInfo: SedEditInfo } {
  const sedInfo = parseSedEditCommand(command)
  if (!sedInfo) throw new Error(`not a sed edit: ${command}`)
  return { fake: fakeToolUseConfirm({ tool: BashTool, input: { command } }), sedInfo }
}

async function mountSed(fake: FakeConfirm, sedInfo: SedEditInfo, readyText = 'Esc to cancel'): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext()
  return mountDialog(
    ({ onDone, onReject }) => (
      <SedEditPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={SED_BADGE}
        sedInfo={sedInfo}
      />
    ),
    { readyText, toolPermissionContext: permissionContext({ workingDirs: [workDir] }) },
  )
}

describe('SedEditPermissionRequest — what it shows', () => {
  test('the substitution as a diff of the file, under an Edit file title', async () => {
    const file = join(workDir, 'conf.ini')
    writeFileSync(file, 'host=OLDHOST\nport=1\n')
    const { fake, sedInfo } = sed(`sed -i 's/OLDHOST/NEWHOST/' ${file}`)
    const dialog = await mountSed(fake, sedInfo)
    try {
      await dialog.waitForText('NEWHOST')
      const text = flat(dialog.frame())
      expect(text).toContain('Edit file')
      expect(text).toContain(relative(getCwd(), file))
      expect(text).toContain('@sedder')
      expect(text).toContain('Do you want to make this edit to conf.ini?')
      expect(text).toContain('OLDHOST')
    } finally {
      await dialog.cleanup()
    }
  })

  test('a pattern that matches nothing says so instead of a diff', async () => {
    const file = join(workDir, 'nomatch.txt')
    writeFileSync(file, 'alpha\n')
    const { fake, sedInfo } = sed(`sed -i 's/zzz/yyy/' ${file}`)
    const dialog = await mountSed(fake, sedInfo, 'Pattern did not match any content')
    try {
      expect(flat(dialog.frame())).not.toContain('File does not exist')
    } finally {
      await dialog.cleanup()
    }
  })

  test('a missing file says so instead of a diff', async () => {
    const file = join(workDir, 'missing.txt')
    const { fake, sedInfo } = sed(`sed -i 's/a/b/' ${file}`)
    const dialog = await mountSed(fake, sedInfo, 'File does not exist')
    try {
      expect(flat(dialog.frame())).toContain('Do you want to make this edit to missing.txt?')
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('SedEditPermissionRequest — a parent re-render', () => {
  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the diff and the simulated edit', async () => {
    const file = join(workDir, 'again.txt')
    writeFileSync(file, 'mode=BEFORE\n')
    const { fake, sedInfo } = sed(`sed -i 's/BEFORE/AFTER/' ${file}`)
    const dialog = await mountSed(fake, sedInfo)
    try {
      await dialog.waitForText('AFTER')
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toMatchObject({ _simulatedSedEdit: { filePath: file, newContent: 'mode=AFTER\n' } })
    } finally {
      await dialog.cleanup()
    }
  })

  test('re-rendering a no-change edit keeps its message', async () => {
    const file = join(workDir, 'still.txt')
    writeFileSync(file, 'nothing here\n')
    const { fake, sedInfo } = sed(`sed -i 's/absent/present/' ${file}`)
    const dialog = await mountSed(fake, sedInfo, 'Pattern did not match any content')
    try {
      await dialog.rerenderSame()
      expect(flat(dialog.frame())).toContain('Pattern did not match any content')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toMatchObject({ _simulatedSedEdit: { filePath: file, newContent: 'nothing here\n' } })
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('SedEditPermissionRequest — choices', () => {
  test('Yes hands BashTool the parsed command plus the simulated edit', async () => {
    const file = join(workDir, 'apply.txt')
    writeFileSync(file, 'one two one\n')
    const command = `sed -i 's/one/uno/g' ${file}`
    const { fake, sedInfo } = sed(command)
    const dialog = await mountSed(fake, sedInfo)
    try {
      await dialog.waitForText('uno')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({
        ...BashTool.inputSchema.parse({ command }),
        _simulatedSedEdit: { filePath: file, newContent: 'uno two uno\n' },
      })
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    } finally {
      await dialog.cleanup()
    }
  })

  test('CRLF line endings are read as LF before the substitution', async () => {
    const file = join(workDir, 'crlf.txt')
    writeFileSync(file, 'a=1\r\nb=2\r\n')
    const { fake, sedInfo } = sed(`sed -i 's/b=2/b=3/' ${file}`)
    const dialog = await mountSed(fake, sedInfo)
    try {
      await dialog.waitForText('b=3')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toMatchObject({ _simulatedSedEdit: { filePath: file, newContent: 'a=1\nb=3\n' } })
    } finally {
      await dialog.cleanup()
    }
  })

  test('a missing file simulates an empty result', async () => {
    const file = join(workDir, 'absent.txt')
    const { fake, sedInfo } = sed(`sed -i 's/a/b/' ${file}`)
    const dialog = await mountSed(fake, sedInfo, 'File does not exist')
    try {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toMatchObject({ _simulatedSedEdit: { filePath: file, newContent: '' } })
    } finally {
      await dialog.cleanup()
    }
  })

  test('the session option switches to acceptEdits; No rejects', async () => {
    const file = join(workDir, 'session.txt')
    writeFileSync(file, 'k=v\n')
    const accept = sed(`sed -i 's/v/w/' ${file}`)
    const dialog = await mountSed(accept.fake, accept.sedInfo)
    try {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(accept.fake, dialog)
      expect(call.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
    } finally {
      await dialog.cleanup()
    }

    const reject = sed(`sed -i 's/v/w/' ${file}`)
    const second = await mountSed(reject.fake, reject.sedInfo)
    try {
      await second.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(reject.fake, second)).toBeUndefined()
      expect(reject.fake.allowed).toEqual([])
    } finally {
      await second.cleanup()
    }
  })
})
