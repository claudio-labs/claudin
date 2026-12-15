// Cover for FilePermissionDialog.tsx, useFilePermissionDialog.ts and the
// attribution half of hooks.ts, written ahead of the slice-ownership refactor
// (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"). The refactor
// deletes the `completionType` prop and the unary-event plumbing these files
// carry, so nothing here passes or asserts on either: the suite pins what the
// dialog renders (title, subtitle, content, question, the option list, the
// footer, the symlink warnings, the IDE prompt), what each choice hands to
// `toolUseConfirm.onAllow` / `onReject` and the onDone / onReject props, the
// Tab feedback inputs, the shift+tab shortcut, and the once-per-tool-use
// permissionPromptCount bump.
//
// The dialog is mounted on a real Ink root (__testutils__/fileDialogHarness.tsx)
// with a real AppState store and keybinding provider; the IDE is a fake MCP
// client handed in through `toolUseContext.options.mcpClients`, so no module is
// mocked. What this cannot reach: hooks.ts's permissionResultToLog /
// decisionReasonToString, which nothing calls (see the cover report).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import * as React from 'react'

import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import {
  type FilePermissionDialogProps,
  FilePermissionDialog,
} from 'src/permissions/ui/FilePermissionDialog/FilePermissionDialog.js'
import type { IDEDiffSupport } from 'src/permissions/ui/FilePermissionDialog/ideDiffConfig.js'
import {
  type ToolInput,
  useFilePermissionDialog,
  type UseFilePermissionDialogProps,
  type UseFilePermissionDialogResult,
} from 'src/permissions/ui/FilePermissionDialog/useFilePermissionDialog.js'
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
import { type FakeIde, fakeIdeClient } from 'src/permissions/ui/FilePermissionDialog/__testutils__/fakeIde.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { Text } from 'src/terminal/ink.js'
import {
  CLAUDE_FOLDER_PERMISSION_PATTERN,
  FILE_EDIT_TOOL_NAME,
  GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN,
} from 'src/tools/FileEditTool/constants.js'

const ANY_WHITESPACE_RE = /\s+/g

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let workDir = ''
let outsideDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'file-dialog-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'file-dialog-work-')))
  outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'file-dialog-outside-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
  rmSync(outsideDir, { recursive: true, force: true })
})

type Parsed = ToolInput & { parsed: true }
const parseInput = (input: unknown): Parsed => ({ ...(input as ToolInput), parsed: true })

type DialogOverrides = Partial<Omit<FilePermissionDialogProps<Parsed>, 'toolUseConfirm' | 'onDone' | 'onReject'>>

async function mount(
  fake: FakeConfirm,
  props: DialogOverrides & { path: string | null },
  opts: { workingDirs?: string[]; readyText?: string } = {},
): Promise<MountedDialog> {
  return mountDialog(
    ({ onDone, onReject }) => (
      <FilePermissionDialog<Parsed>
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={makeToolUseContext()}
        onDone={onDone}
        onReject={onReject}
        title="Edit file"
        parseInput={parseInput}
        workerBadge={undefined}
        {...props}
      />
    ),
    {
      readyText: opts.readyText ?? 'Esc to cancel',
      toolPermissionContext: permissionContext({ workingDirs: opts.workingDirs }),
    },
  )
}

async function withDialog(
  fake: FakeConfirm,
  props: DialogOverrides & { path: string | null },
  run: (dialog: MountedDialog) => Promise<void>,
  opts: { workingDirs?: string[]; readyText?: string } = {},
): Promise<void> {
  const dialog = await mount(fake, props, opts)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

describe('FilePermissionDialog — what it renders', () => {
  test('title, subtitle, content, the default question and the footer', async () => {
    const fake = fakeToolUseConfirm({ input: { file_path: join(workDir, 'a.ts') } })
    await withDialog(
      fake,
      {
        path: join(workDir, 'a.ts'),
        subtitle: 'sub/a.ts',
        content: <Text>CONTENT-MARKER</Text>,
        workerBadge: { name: 'helper', color: 'blue' },
      },
      async dialog => {
        const frame = dialog.frame()
        expect(frame).toContain('Edit file')
        expect(frame).toContain('sub/a.ts')
        expect(frame).toContain('@helper')
        expect(frame).toContain('CONTENT-MARKER')
        expect(frame).toContain('Do you want to proceed?')
        expect(frame).toContain('Esc to cancel · Tab to amend')
        expect(frame.indexOf('CONTENT-MARKER')).toBeLessThan(frame.indexOf('Do you want to proceed?'))
      },
      { workingDirs: [workDir] },
    )
  })

  test('a question node replaces the default question text', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'q.ts'), question: <Text>Custom question node?</Text> },
      async dialog => {
        expect(dialog.frame()).toContain('Custom question node?')
        expect(dialog.frame()).not.toContain('Do you want to proceed?')
      },
      { workingDirs: [workDir] },
    )
  })

  test('a string question is rendered as text', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'q.ts'), question: 'Really write it?' },
      async dialog => {
        expect(dialog.frame()).toContain('Really write it?')
      },
      { workingDirs: [workDir] },
    )
  })

  test('a write inside a working directory offers all edits for the session, with the shortcut', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'in.ts') },
      async dialog => {
        const text = flat(dialog.frame())
        expect(text).toContain('1. Yes')
        expect(text).toContain('2. Yes, allow all edits during this session (shift+tab)')
        expect(text).toContain('3. No')
      },
      { workingDirs: [workDir] },
    )
  })

  test('a write outside every working directory names the directory', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(outsideDir, 'out.ts') }, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain(`2. Yes, allow all edits in ${basename(outsideDir)}/ during this session (shift+tab)`)
    })
  })

  test('a read inside a working directory offers the plain session option', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'r.ts'), operationType: 'read', title: 'Read file' },
      async dialog => {
        const text = flat(dialog.frame())
        expect(text).toContain('Read file')
        expect(text).toContain('2. Yes, during this session')
        expect(text).not.toContain('shift+tab')
      },
      { workingDirs: [workDir] },
    )
  })

  test('a read outside every working directory offers reading from that directory', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(outsideDir, 'r.ts'), operationType: 'read' }, async dialog => {
      expect(flat(dialog.frame())).toContain(`2. Yes, allow reading from ${basename(outsideDir)}/ during this session`)
    })
  })

  test('a file in the project .claudin folder offers the settings option instead', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(getOriginalCwd(), '.claudin', 'cover-probe.json') }, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('2. Yes, and allow Claude to edit its own settings for this session')
      expect(text).not.toContain('allow all edits')
    })
  })

  test('a read in the .claudin folder keeps the ordinary session option', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(getOriginalCwd(), '.claudin', 'cover-probe.json'), operationType: 'read' },
      async dialog => {
        expect(flat(dialog.frame())).not.toContain('edit its own settings')
      },
    )
  })
})

describe('FilePermissionDialog — choices', () => {
  test('Enter on Yes allows once with the parsed input, no rule updates and no feedback', async () => {
    const fake = fakeToolUseConfirm({ input: { file_path: join(workDir, 'y.ts') } })
    await withDialog(
      fake,
      { path: join(workDir, 'y.ts') },
      async dialog => {
        await dialog.press(KEY.enter)
        const call = await waitForAllow(fake, dialog)
        expect(call.input).toEqual({ file_path: join(workDir, 'y.ts'), parsed: true })
        expect(call.updates).toEqual([])
        expect(call.feedback).toBeUndefined()
        expect(dialog.doneCount()).toBe(1)
        expect(dialog.rejectPropCount()).toBe(0)
        expect(fake.rejected).toEqual([])
      },
      { workingDirs: [workDir] },
    )
  })

  test('the session option inside a working directory switches to acceptEdits', async () => {
    const fake = fakeToolUseConfirm({ input: { file_path: join(workDir, 's.ts') } })
    await withDialog(
      fake,
      { path: join(workDir, 's.ts') },
      async dialog => {
        await dialog.press(KEY.down, KEY.enter)
        const call = await waitForAllow(fake, dialog)
        expect(call.input).toEqual({ file_path: join(workDir, 's.ts'), parsed: true })
        expect(call.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
        expect(dialog.doneCount()).toBe(1)
      },
      { workingDirs: [workDir] },
    )
  })

  test('the session option outside the working directories also adds the directory', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(outsideDir, 's.ts') }, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
        { type: 'addDirectories', directories: [outsideDir], destination: 'session' },
      ])
    })
  })

  test('the session option for a read outside adds a Read rule for the directory', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(outsideDir, 'r.ts'), operationType: 'read' }, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toHaveLength(1)
      expect(call.updates[0]).toMatchObject({ type: 'addRules', behavior: 'allow', destination: 'session' })
    })
  })

  test('the .claudin settings option grants the project .claudin pattern for the session', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(getOriginalCwd(), '.claudin', 'cover-probe.json') }, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: FILE_EDIT_TOOL_NAME, ruleContent: CLAUDE_FOLDER_PERMISSION_PATTERN }],
          behavior: 'allow',
          destination: 'session',
        },
      ])
    })
  })

  test('a file in the global config folder grants the global .claudin pattern', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: join(configDir, 'settings.json') }, async dialog => {
      expect(flat(dialog.frame())).toContain('edit its own settings for this session')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: FILE_EDIT_TOOL_NAME, ruleContent: GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN }],
          behavior: 'allow',
          destination: 'session',
        },
      ])
    })
  })

  test('a dialog with no path allows the session with no rule updates', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: null }, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('No rejects: onDone, the onReject prop and toolUseConfirm.onReject without feedback', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'n.ts') },
      async dialog => {
        await dialog.press(KEY.down, KEY.down, KEY.enter)
        const feedback = await waitForReject(fake, dialog)
        expect(feedback).toBeUndefined()
        expect(fake.allowed).toEqual([])
        expect(dialog.doneCount()).toBe(1)
        expect(dialog.rejectPropCount()).toBe(1)
      },
      { workingDirs: [workDir] },
    )
  })

  test('Escape rejects the same way', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'e.ts') },
      async dialog => {
        await dialog.pressEscape()
        const feedback = await waitForReject(fake, dialog)
        expect(feedback).toBeUndefined()
        expect(dialog.doneCount()).toBe(1)
        expect(dialog.rejectPropCount()).toBe(1)
      },
      { workingDirs: [workDir] },
    )
  })

  test('shift+tab picks the session option', async () => {
    const fake = fakeToolUseConfirm({ input: { file_path: join(workDir, 'c.ts') } })
    await withDialog(
      fake,
      { path: join(workDir, 'c.ts') },
      async dialog => {
        await dialog.press(KEY.shiftTab)
        const call = await waitForAllow(fake, dialog)
        expect(call.input).toEqual({ file_path: join(workDir, 'c.ts'), parsed: true })
        expect(call.updates).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
      },
      { workingDirs: [workDir] },
    )
  })
})

describe('FilePermissionDialog — Tab to amend', () => {
  test('Tab on Yes opens an input; its trimmed text reaches onAllow as feedback', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.tab)
        await dialog.waitForText('and tell Claude what to do next')
        expect(dialog.frame()).not.toContain('Tab to amend')
        await dialog.type(' keep going ')
        await dialog.waitForText('keep going')
        await dialog.press(KEY.enter)
        const call = await waitForAllow(fake, dialog)
        expect(call.feedback).toBe('keep going')
        expect(call.updates).toEqual([])
      },
      { workingDirs: [workDir] },
    )
  })

  test('Yes with only whitespace in the input sends no feedback', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.tab)
        await dialog.waitForText('and tell Claude what to do next')
        await dialog.type('   ')
        await dialog.press(KEY.enter)
        const call = await waitForAllow(fake, dialog)
        expect(call.feedback).toBeUndefined()
      },
      { workingDirs: [workDir] },
    )
  })

  test('Tab on No opens an input; its trimmed text reaches onReject', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.down, KEY.down, KEY.tab)
        await dialog.waitForText('and tell Claude what to do differently')
        await dialog.type('use tabs ')
        await dialog.waitForText('use tabs')
        await dialog.press(KEY.enter)
        const feedback = await waitForReject(fake, dialog)
        expect(feedback).toBe('use tabs')
        expect(dialog.rejectPropCount()).toBe(1)
      },
      { workingDirs: [workDir] },
    )
  })

  test('a second Tab closes the input again', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.tab)
        await dialog.waitForText('and tell Claude what to do next')
        await dialog.press(KEY.tab)
        await waitForCondition(() => !dialog.frame().includes('and tell Claude what to do next'), {
          timeoutMs: 2000,
          label: `the Yes input to close:\n${dialog.frame()}`,
        })
        expect(dialog.frame()).toContain('Tab to amend')
      },
      { workingDirs: [workDir] },
    )
  })

  test('a second Tab on No closes its input again', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.down, KEY.down, KEY.tab)
        await dialog.waitForText('and tell Claude what to do differently')
        await dialog.press(KEY.tab)
        await waitForCondition(() => !dialog.frame().includes('what to do differently'), {
          timeoutMs: 2000,
          label: `the No input to close:\n${dialog.frame()}`,
        })
      },
      { workingDirs: [workDir] },
    )
  })

  test('moving off an empty Yes input collapses it; the footer offers Tab only on Yes and No', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.tab)
        await dialog.waitForText('and tell Claude what to do next')
        await dialog.press(KEY.down)
        await waitForCondition(() => !dialog.frame().includes('and tell Claude what to do next'), {
          timeoutMs: 2000,
          label: `the empty Yes input to collapse:\n${dialog.frame()}`,
        })
        // Focus is on the session option now: no Tab hint.
        expect(dialog.frame()).not.toContain('Tab to amend')
        // Only an unfocused option hides its input, so the collapse shows on
        // the way back: Yes comes back closed, not still in input mode.
        await dialog.press(KEY.up)
        await dialog.waitForText('Tab to amend')
        expect(dialog.frame()).not.toContain('and tell Claude what to do next')
      },
      { workingDirs: [workDir] },
    )
  })

  test('moving off an empty No input collapses it', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.down, KEY.down, KEY.tab)
        await dialog.waitForText('and tell Claude what to do differently')
        await dialog.press(KEY.up)
        await waitForCondition(() => !dialog.frame().includes('what to do differently'), {
          timeoutMs: 2000,
          label: `the empty No input to collapse:\n${dialog.frame()}`,
        })
        await dialog.press(KEY.down)
        await dialog.waitForText('Tab to amend')
        expect(dialog.frame()).not.toContain('what to do differently')
      },
      { workingDirs: [workDir] },
    )
  })

  test('moving off a Yes input that holds text keeps it open', async () => {
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: join(workDir, 'f.ts') },
      async dialog => {
        await dialog.press(KEY.tab)
        await dialog.waitForText('and tell Claude what to do next')
        await dialog.type('draft')
        await dialog.waitForText('draft')
        await dialog.press(KEY.down)
        await Bun.sleep(100)
        expect(dialog.frame()).toContain('draft')
      },
      { workingDirs: [workDir] },
    )
  })
})

describe('FilePermissionDialog — symlinks', () => {
  test('a symlink to a file outside the working directory is called out', async () => {
    const target = join(outsideDir, 'target.txt')
    writeFileSync(target, 'x')
    const link = join(workDir, 'link-out.txt')
    symlinkSync(target, link)
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: link }, async dialog => {
      expect(flat(dialog.frame())).toContain(`This will modify ${target} (outside working directory) via a symlink`)
    })
  })

  test('a symlink to a file inside the working directory names its target', async () => {
    // Any real file directly under the cwd will do; nothing is written to it.
    const cwd = getCwd()
    const inside = readdirSync(cwd)
      .map(name => join(cwd, name))
      .find(path => statSync(path).isFile())
    expect(inside).toBeDefined()
    const target = realpathSync(inside!)
    const link = join(workDir, 'link-in.txt')
    symlinkSync(target, link)
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: link }, async dialog => {
      const text = flat(dialog.frame())
      // The target sits under the checkout, so its path is as long as the
      // checkout's and can wrap inside the dialog: compare without the wrap.
      expect(text.replace(ANY_WHITESPACE_RE, '')).toContain(`Symlink target: ${target}`.replace(ANY_WHITESPACE_RE, ''))
      expect(text).not.toContain('outside working directory')
    })
  })

  test('a read through a symlink shows no warning', async () => {
    const target = join(outsideDir, 'read-target.txt')
    writeFileSync(target, 'x')
    const link = join(workDir, 'link-read.txt')
    symlinkSync(target, link)
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(fake, { path: link, operationType: 'read' }, async dialog => {
      const text = flat(dialog.frame())
      expect(text).not.toContain('Symlink target')
      expect(text).not.toContain('via a symlink')
    })
  })

  test('a plain file shows no warning', async () => {
    const plain = join(workDir, 'plain.txt')
    writeFileSync(plain, 'x')
    const fake = fakeToolUseConfirm({ input: {} })
    await withDialog(
      fake,
      { path: plain },
      async dialog => {
        expect(flat(dialog.frame())).not.toContain('Symlink target')
      },
      { workingDirs: [workDir] },
    )
  })
})

describe('FilePermissionDialog — the permission prompt count (hooks.ts)', () => {
  test('a dialog counts one prompt, and a re-render with the same tool use does not count again', async () => {
    const first = fakeToolUseConfirm({ input: {}, toolUseID: 'toolu_count_a' })
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <FilePermissionDialog<Parsed>
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={makeToolUseContext()}
        onDone={onDone}
        onReject={onReject}
        title="Edit file"
        path={join(workDir, 'count.ts')}
        parseInput={parseInput}
        workerBadge={undefined}
      />
    )
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Esc to cancel',
      toolPermissionContext: permissionContext({ workingDirs: [workDir] }),
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })

      // A fresh confirm object for the SAME tool use: the effect re-fires, the
      // guard keeps the count.
      const sameId = fakeToolUseConfirm({ input: {}, toolUseID: 'toolu_count_a' })
      await dialog.rerender(node(sameId, dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)

      const nextId = fakeToolUseConfirm({ input: {}, toolUseID: 'toolu_count_b' })
      await dialog.rerender(node(nextId, dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('useFilePermissionDialog — onChange called more than once', () => {
  // A dialog can answer again before it unmounts (shift+tab, a terminal
  // choice, a late IDE answer). Each answer points toolUseConfirm.onAllow at
  // its own input; wrapping the previous answer's wrapper instead would hand
  // the original onAllow the FIRST answer's input, behind one layer per call.
  test('each call forwards its own input, through one wrapper over the original onAllow', async () => {
    const file = join(workDir, 'answered-again.ts')
    const fake = fakeToolUseConfirm({ input: { file_path: file } })
    let hook: UseFilePermissionDialogResult<Parsed> | undefined
    function Probe({ onDone, onReject }: { onDone: () => void; onReject: () => void }): React.ReactNode {
      // Built without completionType, which the slice-ownership refactor
      // deletes; the cast stays valid once it is gone.
      const props: Omit<UseFilePermissionDialogProps<Parsed>, 'completionType'> = {
        filePath: file,
        languageName: 'none',
        toolUseConfirm: fake.toolUseConfirm,
        onDone,
        onReject,
        parseInput,
      }
      hook = useFilePermissionDialog(props as UseFilePermissionDialogProps<Parsed>)
      return <Text>hook mounted</Text>
    }
    const dialog = await mountDialog(({ onDone, onReject }) => <Probe onDone={onDone} onReject={onReject} />, {
      readyText: 'hook mounted',
      toolPermissionContext: permissionContext({ workingDirs: [workDir] }),
    })
    try {
      for (const answer of [1, 2, 3]) {
        hook!.onChange({ type: 'accept-once' }, { ...parseInput({ file_path: file }), answer })
      }
      expect(fake.allowed.map(call => call.input)).toEqual([1, 2, 3].map(answer => ({ file_path: file, parsed: true, answer })))

      // What is left installed reaches the original once, with the last input.
      fake.toolUseConfirm.onAllow({ raw: true }, [], 'late')
      expect(fake.allowed.slice(3)).toEqual([
        { input: { file_path: file, parsed: true, answer: 3 }, updates: [], feedback: 'late' },
      ])
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('FilePermissionDialog — the IDE diff', () => {
  let ide: FakeIde | undefined

  afterAll(() => {
    ide?.release()
  })

  const ideDiffSupport: IDEDiffSupport<Parsed> = {
    getConfig: input => ({
      filePath: String(input.file_path),
      edits: [{ old_string: 'old', new_string: 'new' }],
    }),
    applyChanges: (input, edits) => ({ ...input, applied: edits.map(e => e.new_string).join('|') }),
  }

  async function mountWithIde(
    fake: FakeConfirm,
    path: string,
    client: FakeIde,
    readyText = 'Opened changes in',
  ): Promise<MountedDialog> {
    return mountDialog(
      ({ onDone, onReject }) => (
        <FilePermissionDialog<Parsed>
          toolUseConfirm={fake.toolUseConfirm}
          toolUseContext={makeToolUseContext([client.connection])}
          onDone={onDone}
          onReject={onReject}
          title="Edit file"
          path={path}
          parseInput={parseInput}
          ideDiffSupport={ideDiffSupport}
          workerBadge={undefined}
        />
      ),
      { readyText, toolPermissionContext: permissionContext({ workingDirs: [workDir] }) },
    )
  }

  test('with an IDE connected the terminal shows the IDE prompt; a choice there closes the tab', async () => {
    const file = join(workDir, 'ide.ts')
    writeFileSync(file, 'old\n')
    ide = fakeIdeClient({ hold: true })
    const fake = fakeToolUseConfirm({ input: { file_path: file } })
    const dialog = await mountWithIde(fake, file, ide)
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Opened changes in TestIDE ⧉')
      expect(text).toContain('ide.ts')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, parsed: true })
      await waitForCondition(() => ide!.calls.includes('close_tab'), { label: 'close_tab RPC' })
    } finally {
      await dialog.cleanup()
      ide.release()
    }
  })

  test('an edit saved in the IDE goes through applyChanges into onAllow', async () => {
    const file = join(workDir, 'ide-save.ts')
    writeFileSync(file, 'old\n')
    const client = fakeIdeClient({ saved: 'saved-by-ide\n' })
    const fake = fakeToolUseConfirm({ input: { file_path: file } })
    const dialog = await mountWithIde(fake, file, client)
    try {
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual({ file_path: file, parsed: true, applied: 'saved-by-ide\n' })
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    } finally {
      await dialog.cleanup()
      client.release()
    }
  })

  test('a failed IDE call falls back to the terminal dialog', async () => {
    const file = join(workDir, 'ide-fail.ts')
    writeFileSync(file, 'old\n')
    const client = fakeIdeClient({ fail: true })
    const fake = fakeToolUseConfirm({ input: { file_path: file } })
    const dialog = await mountWithIde(fake, file, client, 'Do you want to proceed?')
    try {
      expect(dialog.frame()).not.toContain('Opened changes in')
    } finally {
      await dialog.cleanup()
      client.release()
    }
  })
})
