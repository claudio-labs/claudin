// Cover for FallbackPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which removes the unary-event object this dialog builds and hands
// usePermissionRequestLogging. Nothing here passes or asserts on that object:
// the suite pins what the generic "Tool use" dialog shows — the
// `<name>(<tool use message>)` line with an MCP tool's " (MCP)" suffix moved
// out of the name, the description cut to three lines, the rule explanation —
// the option list (the always-allow row hidden under managed-only rules), what
// each choice and Esc hand to toolUseConfirm and the onDone / onReject props,
// the Tab feedback inputs, the once-per-tool-use permissionPromptCount bump,
// and that an equal-props re-render (this file is React-Compiler output) keeps
// the screen and the answer.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness).
// The tool is a minimal fake carrying only what the dialog reads — the
// dialog exists for tools with no dedicated one, so no built-in fits better.
// Managed-only rules are set in the policySettings slot of the settings cache,
// the read path getSettingsForSource consults first; nothing is written.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache, setCachedSettingsForSource } from 'src/platform/settings/settingsCache.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import { FallbackPermissionRequest } from 'src/permissions/ui/FallbackPermissionRequest.js'
import {
  type FakeConfirm,
  fakeToolUseConfirm,
  flat,
  KEY,
  makeToolUseContext,
  type MountedDialog,
  mountDialog,
  waitForAllow,
  waitForReject,
} from 'src/permissions/ui/FilePermissionDialog/__testutils__/fileDialogHarness.js'
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'

const ALWAYS_ALLOW_RE = /Yes, and don.t ask again/

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'fallback-request-cfg-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterEach(() => {
  resetSettingsCache()
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

type ScribbleInput = { target: string }

/** A tool with no dedicated dialog: only what FallbackPermissionRequest reads. */
function scribbleTool(over: { name?: string; userFacingName?: string; isMcp?: boolean } = {}) {
  return {
    name: over.name ?? 'Scribble',
    ...(over.isMcp === undefined ? {} : { isMcp: over.isMcp }),
    userFacingName: () => over.userFacingName ?? 'Scribble',
    renderToolUseMessage: (input: ScribbleInput) => `target: ${input.target}`,
  }
}

function scribble(
  opts: {
    input?: ScribbleInput
    tool?: ReturnType<typeof scribbleTool>
    description?: string
    toolUseID?: string
    permissionResult?: PermissionDecision
  } = {},
): FakeConfirm {
  return fakeToolUseConfirm({
    tool: opts.tool ?? scribbleTool(),
    input: opts.input ?? { target: 'a.txt' },
    description: opts.description ?? 'Scribbles on a file',
    toolUseID: opts.toolUseID,
    permissionResult: opts.permissionResult,
  })
}

async function mountFallback(fake: FakeConfirm, workerBadge?: WorkerBadgeProps): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext()
  return mountDialog(
    ({ onDone, onReject }) => (
      <FallbackPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={workerBadge}
      />
    ),
    { readyText: 'Esc to cancel' },
  )
}

async function withFallback(fake: FakeConfirm, run: (dialog: MountedDialog) => Promise<void>): Promise<void> {
  const dialog = await mountFallback(fake)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

describe('FallbackPermissionRequest — what it shows', () => {
  test('title, the tool use line, the description, the question and three options', async () => {
    const dialog = await mountFallback(scribble(), { name: 'helper', color: 'blue' })
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Tool use')
      expect(text).toContain('@helper')
      expect(text).toContain('Scribble(target: a.txt)')
      expect(text).not.toContain('(MCP)')
      expect(text).toContain('Scribbles on a file')
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain('1. Yes')
      expect(text).toContain(`2. Yes, and don't ask again for Scribble commands in ${getOriginalCwd()}`)
      expect(text).toContain('3. No')
      expect(text).toContain('Esc to cancel · Tab to amend')
    } finally {
      await dialog.cleanup()
    }
  })

  test('an MCP tool shows its " (MCP)" suffix after the call, not in the name', async () => {
    const tool = scribbleTool({ name: 'mcp__notes__scribble', userFacingName: 'notes - scribble (MCP)', isMcp: true })
    await withFallback(scribble({ tool }), async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('notes - scribble(target: a.txt) (MCP)')
      expect(text).toContain(`Yes, and don't ask again for notes - scribble commands in ${getOriginalCwd()}`)
      expect(text).not.toContain('scribble (MCP) commands')
    })
  })

  test('a long description is cut to its first three lines', async () => {
    const description = ['line-one', 'line-two', 'line-three', 'line-four', 'line-five'].join('\n')
    await withFallback(scribble({ description }), async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('line-one line-two line-three…')
      expect(text).not.toContain('line-four')
    })
  })

  test('the rule that asked is explained above the question', async () => {
    const permissionResult: PermissionDecision = {
      behavior: 'ask',
      message: 'Allow?',
      decisionReason: {
        type: 'rule',
        rule: { source: 'localSettings', ruleBehavior: 'ask', ruleValue: { toolName: 'Scribble' } },
      },
    }
    await withFallback(scribble({ permissionResult }), async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule Scribble requires confirmation for this tool.')
    })
  })

  test('managed-only permission rules hide the always-allow option', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = scribble()
    await withFallback(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
    })
  })
})

describe('FallbackPermissionRequest — choices', () => {
  test('Yes allows the input once, with no rule', async () => {
    const input = { target: 'once.txt' }
    const fake = scribble({ input })
    await withFallback(fake, async dialog => {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test('the always-allow option adds a whole-tool rule under the tool name, in local settings', async () => {
    const tool = scribbleTool({ name: 'mcp__notes__scribble', userFacingName: 'notes - scribble (MCP)', isMcp: true })
    const fake = scribble({ tool })
    await withFallback(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'mcp__notes__scribble' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('No rejects and calls both props', async () => {
    const fake = scribble()
    await withFallback(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc rejects with no feedback and calls both props', async () => {
    const fake = scribble()
    await withFallback(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on Yes takes feedback that reaches onAllow trimmed', async () => {
    const fake = scribble()
    await withFallback(fake, async dialog => {
      await dialog.press(KEY.tab)
      await dialog.waitForText('tell Claude what to do next')
      await dialog.type(' go on ')
      await dialog.waitForText('go on')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.feedback).toBe('go on')
      expect(call.updates).toEqual([])
    })
  })

  test('Tab on No takes feedback that reaches onReject trimmed', async () => {
    const fake = scribble()
    await withFallback(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('tell Claude what to do differently')
      await dialog.type('not that file ')
      await dialog.waitForText('not that file')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('not that file')
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })
})

describe('FallbackPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const tool = scribbleTool()
    const toolUseContext = makeToolUseContext()
    const first = scribble({ tool, toolUseID: 'toolu_fallback_a' })
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <FallbackPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })
      const sameId = scribble({ tool, toolUseID: 'toolu_fallback_a' })
      await dialog.rerender(node(sameId, dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      const nextId = scribble({ tool, toolUseID: 'toolu_fallback_b' })
      await dialog.rerender(node(nextId, dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })

  test('a re-render for another tool shows that tool and answers for it', async () => {
    const toolUseContext = makeToolUseContext()
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <FallbackPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const first = scribble()
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      const doodle = scribbleTool({ name: 'Doodle', userFacingName: 'Doodle' })
      const second = scribble({ tool: doodle, input: { target: 'b.txt' } })
      await dialog.rerender(node(second, dialog.onDone, dialog.onReject))
      await dialog.waitForText('Doodle(target: b.txt)')
      const text = flat(dialog.frame())
      expect(text).toContain(`Yes, and don't ask again for Doodle commands in ${getOriginalCwd()}`)
      expect(text).not.toContain('Scribble(')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(second, dialog)
      expect(call.updates).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Doodle' }], behavior: 'allow', destination: 'localSettings' },
      ])
      expect(first.allowed).toEqual([])
    } finally {
      await dialog.cleanup()
    }
  })

  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the screen and the answer', async () => {
    const input = { target: 'again.txt' }
    const fake = scribble({ input })
    await withFallback(fake, async dialog => {
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(dialog.promptCount()).toBe(1)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Scribble' }], behavior: 'allow', destination: 'localSettings' },
      ])
    })
  })
})
