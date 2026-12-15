// Cover for PowerShellPermissionRequest.tsx, written ahead of the
// slice-ownership refactor (.claudin/plans/sprightly-humming-aurora.md,
// "CompletionType"), which removes the unary-event object this dialog builds
// and hands usePermissionRequestLogging. Nothing here passes or asserts on
// that object. The suite pins: the title, the full command, the description
// and the rule explanation; the option list per permission result — the
// editable "don't ask again" prefix (seeded with the raw command, refined to
// the static prefix of the first subcommand that is not read-only, left alone
// when there is none, and offered for a multi-line command only once refined),
// the suggestions label for a directory, nothing when there is no suggestion
// or rules are managed-only; what each choice, an edited or emptied prefix
// and Esc hand to toolUseConfirm and the onDone / onReject props; the Tab
// feedback inputs and the footer hint; ctrl+d (debug view) and ctrl+e
// (explanation); and the once-per-tool-use permissionPromptCount bump.
//
// Each permission result is the real one (hasPermissionsToUseTool →
// PowerShellTool.checkPermissions), and the dialog's prefix refinement runs the
// real parser: installFakePwsh({ astFixtures: true }) answers the pwsh spawn
// with the AST a real pwsh printed for that command (__fixtures__/ast/), so
// every command here is one the capture corpus holds. The explanation's model
// call (generatePermissionExplanation) is the only other spy.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import { resetSettingsCache, setCachedSettingsForSource } from 'src/platform/settings/settingsCache.js'
import { hasPermissionsToUseTool } from 'src/permissions/permissions.js'
import * as permissionExplainer from 'src/permissions/permissionExplainer.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import type { PermissionUpdate } from 'src/permissions/PermissionUpdateSchema.js'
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
import { PowerShellPermissionRequest } from 'src/permissions/ui/PowerShellPermissionRequest/PowerShellPermissionRequest.js'
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { AssistantMessage } from 'src/shared/types/message.js'
import {
  makePermissionContext,
  makeToolUseContext as makeCheckContext,
  type PermissionRules,
} from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { type FakePwsh, installFakePwsh } from 'src/tools/PowerShellTool/__testutils__/fakePwsh.js'
import { PowerShellTool } from 'src/tools/PowerShellTool/PowerShellTool.js'

const ALWAYS_ALLOW_RE = /Yes, and (don.t ask again|always allow)/
const PREFIX_ROW = 'Yes, and don’t ask again for: '

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let pwsh: FakePwsh | undefined

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'pwsh-request-cfg-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  pwsh = installFakePwsh({ astFixtures: true })
})

afterEach(() => {
  resetSettingsCache()
})

afterAll(() => {
  pwsh?.restore()
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

const ASSISTANT = { message: { id: 'msg_pwsh_dialog' } } as unknown as AssistantMessage

/** The decision the permission pipeline hands the dialog for this command. */
async function decide(command: string, rules: PermissionRules = {}): Promise<PermissionDecision> {
  const decision = await hasPermissionsToUseTool(
    PowerShellTool,
    { command },
    makeCheckContext(makePermissionContext(rules)),
    ASSISTANT,
    'toolu_pwsh_decide',
  )
  if (decision.behavior !== 'ask') throw new Error(`expected an ask for ${command}, got ${decision.behavior}`)
  return decision
}

async function pwshConfirm(command: string, opts: { rules?: PermissionRules; toolUseID?: string } = {}): Promise<FakeConfirm> {
  return fakeToolUseConfirm({
    tool: PowerShellTool,
    input: { command },
    description: 'Runs the cmdlet for the test',
    toolUseID: opts.toolUseID,
    permissionResult: await decide(command, opts.rules),
  })
}

async function mountPwsh(
  fake: FakeConfirm,
  opts: { debug?: boolean; workerBadge?: WorkerBadgeProps } = {},
): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext([], { debug: opts.debug })
  return mountDialog(
    ({ onDone, onReject }) => (
      <PowerShellPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={opts.workerBadge}
      />
    ),
    { readyText: 'Esc to cancel' },
  )
}

async function withPwsh(
  fake: FakeConfirm,
  run: (dialog: MountedDialog) => Promise<void>,
  opts: { debug?: boolean } = {},
): Promise<void> {
  const dialog = await mountPwsh(fake, opts)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

function prefixRule(ruleContent: string): PermissionUpdate[] {
  return [{ type: 'addRules', rules: [{ toolName: 'PowerShell', ruleContent }], behavior: 'allow', destination: 'localSettings' }]
}

describe('PowerShellPermissionRequest — what it shows', () => {
  test('title, the command, description, explanation, question, options and footer', async () => {
    const dialog = await mountPwsh(await pwshConfirm('Stop-Process -Name notepad'), {
      workerBadge: { name: 'winhelper', color: 'magenta' },
    })
    try {
      await dialog.waitForText(`${PREFIX_ROW}Stop-Process:*`)
      const text = flat(dialog.frame())
      expect(text).toContain('PowerShell command')
      expect(text).toContain('@winhelper')
      expect(text).toContain('Stop-Process -Name notepad')
      expect(text).toContain('Runs the cmdlet for the test')
      expect(text).toContain('This command requires approval')
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain('1. Yes')
      expect(text).toContain(`2. ${PREFIX_ROW}Stop-Process:*`)
      expect(text).toContain('3. No')
      expect(text).toContain('Esc to cancel · Tab to amend · ctrl+e to explain')
      expect(text).not.toContain('debug info')
    } finally {
      await dialog.cleanup()
    }
  })

  test('an ask rule is explained, and with no suggestion there is no always-allow option', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad', { rules: { ask: ['PowerShell(Stop-Process:*)'] } })
    await withPwsh(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule PowerShell(Stop-Process:*) requires confirmation for this command.')
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
    })
  })

  test('a directory suggestion is offered as a label, and choosing it applies every suggestion', async () => {
    const fake = await pwshConfirm('Remove-Item ./build/out.txt')
    const result = fake.toolUseConfirm.permissionResult
    const suggestions = ('suggestions' in result ? result.suggestions : undefined) ?? []
    expect(suggestions.map(s => s.type)).toEqual(['addDirectories', 'setMode'])
    await withPwsh(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('2. Yes, and always allow access to build/ from this project')
      expect(text).not.toContain(PREFIX_ROW)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(suggestions)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('managed-only permission rules hide the always-allow option', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await Bun.sleep(200)
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
    })
  })
})

describe('PowerShellPermissionRequest — the editable prefix', () => {
  test('a cmdlet is refined from the raw command to `<cmdlet>:*`; choosing it saves that rule locally', async () => {
    const input = { command: 'Stop-Process -Name notepad' }
    const fake = await pwshConfirm(input.command)
    await withPwsh(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}Stop-Process:*`)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual(input)
      expect(call.updates).toEqual(prefixRule('Stop-Process:*'))
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('the refinement skips a read-only first subcommand', async () => {
    const fake = await pwshConfirm('Get-Process | Stop-Process')
    await withPwsh(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}Stop-Process:*`)
      expect(dialog.frame()).not.toContain('Get-Process:*')
    })
  })

  test('two rules for one cmdlet collapse into the one editable prefix', async () => {
    const fake = await pwshConfirm('Stop-Process -Name a; Stop-Process -Name b')
    await withPwsh(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}Stop-Process:*`)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('Stop-Process:*'))
    })
  })

  test('with no prefix to extract, the raw command stays the prefix', async () => {
    const fake = await pwshConfirm('Get-Process | ./filter.ps1')
    await withPwsh(fake, async dialog => {
      // Give the refinement time to resolve; it finds nothing to suggest.
      await Bun.sleep(300)
      expect(flat(dialog.frame())).toContain(`${PREFIX_ROW}Get-Process | ./filter.ps1`)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('Get-Process | ./filter.ps1'))
    })
  })

  test('a multi-line command is offered the extracted prefix', async () => {
    const fake = await pwshConfirm('code\n.\\build.ps1')
    await withPwsh(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}code:*`)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('code:*'))
    })
  })

  test('an edited prefix is saved trimmed', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}Stop-Process:*`)
      await dialog.press(KEY.down, KEY.backspace, KEY.backspace)
      await dialog.type(' -Name note*  ')
      await dialog.waitForText('Stop-Process -Name note*')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('Stop-Process -Name note*'))
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('an emptied prefix allows once, with no rule', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}Stop-Process:*`)
      await dialog.press(KEY.down, ...Array.from({ length: 'Stop-Process:*'.length }, () => KEY.backspace))
      // The placeholder shows once the input is empty.
      await dialog.waitForText(`${PREFIX_ROW}command prefix (e.g., Get-Process:*)`)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
    })
  })
})

describe('PowerShellPermissionRequest — Yes, No, Esc and feedback', () => {
  test('Yes allows the input once, with no rule and no feedback', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(fake.toolUseConfirm.input)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test('No rejects with no feedback and calls both props', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc rejects with no feedback and calls both props', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on Yes takes feedback that reaches onAllow trimmed; the hint goes while it is open', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.press(KEY.tab)
      await dialog.waitForText('and tell Claude what to do next')
      expect(dialog.frame()).not.toContain('Tab to amend')
      await dialog.type(' then list them ')
      await dialog.waitForText('then list them')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.feedback).toBe('then list them')
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on No takes feedback that reaches onReject trimmed', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('and tell Claude what to do differently')
      await dialog.type('close it gracefully ')
      await dialog.waitForText('close it gracefully')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('close it gracefully')
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('the Tab hint shows only on Yes and No', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      expect(dialog.frame()).toContain('Tab to amend')
      await dialog.press(KEY.down)
      await waitForCondition(() => !dialog.frame().includes('Tab to amend'), {
        timeoutMs: 2000,
        label: `the hint to leave on the prefix row:\n${dialog.frame()}`,
      })
      await dialog.press(KEY.down)
      await dialog.waitForText('Tab to amend')
    })
  })
})

describe('PowerShellPermissionRequest — keybindings', () => {
  test('ctrl+d swaps the options for the decision debug view and back', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(
      fake,
      async dialog => {
        expect(flat(dialog.frame())).toContain('Ctrl+d to show debug info')
        await dialog.press(KEY.ctrlD)
        await dialog.waitForText('Ctrl-D to hide debug info')
        const text = flat(dialog.frame())
        expect(text).toContain('Behavior ask')
        expect(text).toContain('Message This command requires approval')
        expect(text).not.toContain('Do you want to proceed?')
        await dialog.press(KEY.ctrlD)
        await dialog.waitForText('Do you want to proceed?')
        expect(dialog.frame()).not.toContain('Behavior')
      },
      { debug: true },
    )
  })

  test('without --debug the debug view has no hide hint and the footer no show hint', async () => {
    const fake = await pwshConfirm('Stop-Process -Name notepad')
    await withPwsh(fake, async dialog => {
      expect(dialog.frame()).not.toContain('debug info')
      await dialog.press(KEY.ctrlD)
      await dialog.waitForText('Behavior')
      expect(dialog.frame()).not.toContain('debug info')
    })
  })

  test('ctrl+e shows the explanation in place of the description and back', async () => {
    const explain = spyOn(permissionExplainer, 'generatePermissionExplanation').mockResolvedValue({
      riskLevel: 'MEDIUM',
      explanation: 'Stops the notepad process.',
      reasoning: 'I need the file handle released.',
      risk: 'Unsaved notes are lost',
    })
    try {
      const fake = await pwshConfirm('Stop-Process -Name notepad')
      await withPwsh(fake, async dialog => {
        await dialog.press(KEY.ctrlE)
        await dialog.waitForText('Stops the notepad process.')
        const text = flat(dialog.frame())
        expect(text).toContain('I need the file handle released.')
        expect(text).toContain('Med risk: Unsaved notes are lost')
        expect(text).toContain('ctrl+e to hide')
        expect(text).not.toContain('Runs the cmdlet for the test')
        expect(explain).toHaveBeenCalledTimes(1)
        expect(explain.mock.calls[0]?.[0]).toMatchObject({
          toolName: 'PowerShell',
          toolInput: { command: 'Stop-Process -Name notepad' },
          toolDescription: 'Runs the cmdlet for the test',
        })
        await dialog.press(KEY.ctrlE)
        await dialog.waitForText('ctrl+e to explain')
        expect(flat(dialog.frame())).toContain('Runs the cmdlet for the test')
      })
    } finally {
      explain.mockRestore()
    }
  })
})

describe('PowerShellPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const toolUseContext = makeToolUseContext()
    const permissionResult = await decide('Stop-Process -Name notepad')
    const confirm = (toolUseID: string) =>
      fakeToolUseConfirm({
        tool: PowerShellTool,
        input: { command: 'Stop-Process -Name notepad' },
        toolUseID,
        permissionResult,
      })
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <PowerShellPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const first = confirm('toolu_pwsh_a')
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })
      await dialog.rerender(node(confirm('toolu_pwsh_a'), dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      await dialog.rerender(node(confirm('toolu_pwsh_b'), dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })

  test('every command this suite parses has a captured AST', () => {
    expect(pwsh?.parseMisses).toEqual([])
  })
})
