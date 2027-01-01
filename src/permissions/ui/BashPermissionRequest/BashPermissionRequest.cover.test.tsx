// Cover for BashPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which removes the unary-event object this dialog builds and hands
// usePermissionRequestLogging. Nothing here passes or asserts on that object.
// The suite pins: the route of a `sed -i` command to the file-edit dialog; the
// title (unsandboxed when sandboxing is on but the command is excluded), the
// full command however long, the description and the rule explanation; the
// option list per permission result — the editable "don't ask again" prefix
// (seeded from the command, refined by the static prefix extractor, or taken
// from the backend's single rule for a compound command), the suggestions
// label (two rules, or a directory), nothing when there is no suggestion or
// rules are managed-only; what each choice, an edited or emptied prefix and
// Esc hand to toolUseConfirm and the onDone / onReject props; the Tab feedback
// inputs and the footer hint; ctrl+d (debug view) and ctrl+e (explanation);
// the once-per-tool-use permissionPromptCount bump; and that an equal-props
// re-render (this file is React-Compiler output) keeps the screen and the
// answer.
//
// Each permission result is the real one: the command goes through
// hasPermissionsToUseTool → BashTool.checkPermissions with a rules table from
// BashTool's own permission harness. The only spies sit at boundaries — the
// sandbox adapter's statics (overrideSandbox) and the model call behind the
// explanation (generatePermissionExplanation).
//
// Not reachable under `bun test`, because feature('BASH_CLASSIFIER') reads
// false: ClassifierCheckingSubtitle, the classifier subtitle / auto-approved
// states, the yes-classifier-reviewed branch of onSelect, and the async
// generic-description effect past its isClassifierPermissionsEnabled() guard.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import { getFlagSettingsInline, setFlagSettingsInline } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache, setCachedSettingsForSource } from 'src/platform/settings/settingsCache.js'
import { hasPermissionsToUseTool } from 'src/permissions/permissions.js'
import * as permissionExplainer from 'src/permissions/permissionExplainer.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import type { PermissionUpdate } from 'src/permissions/PermissionUpdateSchema.js'
import { BashPermissionRequest } from 'src/permissions/ui/BashPermissionRequest/BashPermissionRequest.js'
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
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { AssistantMessage } from 'src/shared/types/message.js'
import {
  makePermissionContext,
  makeToolUseContext as makeCheckContext,
  overrideSandbox,
  type PermissionRules,
  resetPermissionState,
} from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'

const ALWAYS_ALLOW_RE = /Yes, and (don.t ask again|always allow)/
const PREFIX_ROW = 'Yes, and don’t ask again for: '

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedFlagSettings = getFlagSettingsInline()
let configDir = ''
let workDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'bash-request-cfg-')))
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'bash-request-work-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterEach(() => {
  resetPermissionState()
  setFlagSettingsInline(savedFlagSettings)
  resetSettingsCache()
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

const ASSISTANT = { message: { id: 'msg_bash_dialog' } } as unknown as AssistantMessage

/** The decision the permission pipeline hands the dialog for this command. */
async function decide(command: string, rules: PermissionRules = {}): Promise<PermissionDecision> {
  const decision = await hasPermissionsToUseTool(
    BashTool,
    { command },
    makeCheckContext(makePermissionContext(rules)),
    ASSISTANT,
    'toolu_bash_decide',
  )
  if (decision.behavior !== 'ask') throw new Error(`expected an ask for ${command}, got ${decision.behavior}`)
  return decision
}

async function bashConfirm(
  command: string,
  opts: { rules?: PermissionRules; toolUseID?: string; description?: string } = {},
): Promise<FakeConfirm> {
  return fakeToolUseConfirm({
    tool: BashTool,
    input: { command },
    description: opts.description ?? 'Runs the command for the test',
    toolUseID: opts.toolUseID,
    permissionResult: await decide(command, opts.rules),
  })
}

async function mountBash(
  fake: FakeConfirm,
  opts: { debug?: boolean; workerBadge?: WorkerBadgeProps; readyText?: string; workingDirs?: string[] } = {},
): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext([], { debug: opts.debug })
  return mountDialog(
    ({ onDone, onReject }) => (
      <BashPermissionRequest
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
      toolPermissionContext: permissionContext({ workingDirs: opts.workingDirs }),
    },
  )
}

async function withBash(
  fake: FakeConfirm,
  run: (dialog: MountedDialog) => Promise<void>,
  opts: { debug?: boolean } = {},
): Promise<void> {
  const dialog = await mountBash(fake, opts)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

function prefixRule(ruleContent: string): PermissionUpdate[] {
  return [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent }], behavior: 'allow', destination: 'localSettings' }]
}

describe('BashPermissionRequest — what it shows', () => {
  test('title, the command, description, explanation, question, options and footer', async () => {
    const dialog = await mountBash(await bashConfirm('npm run build'), { workerBadge: { name: 'builder', color: 'blue' } })
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Bash command')
      expect(text).not.toContain('unsandboxed')
      expect(text).toContain('@builder')
      expect(text).toContain('npm run build')
      expect(text).toContain('Runs the command for the test')
      expect(text).toContain('This command requires approval')
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain('1. Yes')
      expect(text).toContain(`2. ${PREFIX_ROW}npm run:*`)
      expect(text).toContain('3. No')
      expect(text).toContain('Esc to cancel · Tab to amend · ctrl+e to explain')
      expect(text).not.toContain('debug info')
    } finally {
      await dialog.cleanup()
    }
  })

  test('the command is shown in full, past the truncation the transcript applies', async () => {
    const command = ['npm run lint', 'npm run build', 'npm run third-step', 'npm run fourth-step'].join('\n')
    await withBash(await bashConfirm(command), async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('npm run third-step')
      expect(text).toContain('npm run fourth-step')
    })
  })

  test('sandboxing on: a sandboxed command keeps the plain title, an excluded one is marked unsandboxed', async () => {
    overrideSandbox({ isSandboxingEnabled: () => true })
    const sandboxed = await bashConfirm('npm run build')
    await withBash(sandboxed, async dialog => {
      expect(dialog.frame()).not.toContain('unsandboxed')
    })

    setFlagSettingsInline({ sandbox: { excludedCommands: ['npm run:*'] } })
    resetSettingsCache()
    const excluded = await bashConfirm('npm run build')
    await withBash(excluded, async dialog => {
      expect(flat(dialog.frame())).toContain('Bash command (unsandboxed)')
    })
  })

  test('an ask rule is explained, and with no suggestion there is no always-allow option', async () => {
    const fake = await bashConfirm('npm publish', { rules: { ask: ['Bash(npm publish:*)'] } })
    await withBash(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule Bash(npm publish:*) requires confirmation for this command.')
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
    })
  })

  test('a directory suggestion is offered as a label, and choosing it applies every suggestion', async () => {
    // Two subcommands, but not decided per subcommand: the static prefix
    // refinement runs over them, yet the label wins — an editable Bash prefix
    // cannot carry a directory.
    const fake = await bashConfirm('ls; echo hi > /etc/claudin-dialog-probe')
    const result = fake.toolUseConfirm.permissionResult
    const suggestions = ('suggestions' in result ? result.suggestions : undefined) ?? []
    expect(suggestions).toEqual([{ type: 'addDirectories', directories: ['/etc'], destination: 'session' }])
    await withBash(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('2. Yes, and always allow access to etc/ from this project')
      expect(text).not.toContain(PREFIX_ROW)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(suggestions)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('managed-only permission rules hide the always-allow option', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
    })
  })

  test('a sed -i command is shown as a file edit', async () => {
    const file = join(workDir, 'settings.ini')
    writeFileSync(file, 'mode=OLDMODE\n')
    const command = `sed -i 's/OLDMODE/NEWMODE/' ${file}`
    const fake = fakeToolUseConfirm({ tool: BashTool, input: { command }, permissionResult: { behavior: 'ask', message: 'Allow?' } })
    const dialog = await mountBash(fake, { workingDirs: [workDir] })
    try {
      await dialog.waitForText('NEWMODE')
      const text = flat(dialog.frame())
      expect(text).toContain('Edit file')
      expect(text).toContain('Do you want to make this edit to settings.ini?')
      expect(text).not.toContain('Bash command')
    } finally {
      await dialog.cleanup()
    }
  })
})

describe('BashPermissionRequest — the editable prefix', () => {
  test('a two-word command seeds `<cmd> <sub>:*`; choosing it saves that rule locally', async () => {
    const input = { command: 'npm run build' }
    const fake = await bashConfirm(input.command)
    await withBash(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toEqual(input)
      expect(call.updates).toEqual(prefixRule('npm run:*'))
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('a command with no word prefix starts as itself and is refined to `<cmd>:*`', async () => {
    const fake = await bashConfirm('./deploy.sh')
    await withBash(fake, async dialog => {
      await dialog.waitForText(`${PREFIX_ROW}./deploy.sh:*`)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('./deploy.sh:*'))
    })
  })

  test('an edited prefix is saved trimmed', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      await dialog.press(KEY.down, KEY.backspace, KEY.backspace)
      await dialog.type(' build:*  ')
      await dialog.waitForText('npm run build:*')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('npm run build:*'))
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('an emptied prefix allows once, with no rule', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      await dialog.press(KEY.down, ...Array.from({ length: 'npm run:*'.length }, () => KEY.backspace))
      // The placeholder shows once the input is empty.
      await dialog.waitForText(`${PREFIX_ROW}command prefix (e.g., npm run:*)`)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('a compound command with one rule to approve seeds the backend rule', async () => {
    const fake = await bashConfirm('cd src && npm test')
    await withBash(fake, async dialog => {
      expect(flat(dialog.frame())).toContain(`${PREFIX_ROW}npm test:*`)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('npm test:*'))
    })
  })

  test('an ask rule on one command offers a rule for the other', async () => {
    const fake = await bashConfirm('git push && npm run build', { rules: { ask: ['Bash(git push:*)'] } })
    await withBash(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule Bash(git push:*) requires confirmation')
      expect(text).toContain(`${PREFIX_ROW}npm run:*`)
    })
  })

  test('a protected path in one command offers the rules of them all', async () => {
    const fake = await bashConfirm('npm run build && cp x .git/hooks/y')
    await withBash(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('.git/hooks/y which is a sensitive file')
      expect(text).toContain("2. Yes, and don't ask again for npm run and cp x commands in")
    })
  })

  test('a compound command with two rules offers them together as a label', async () => {
    const fake = await bashConfirm('npm install && npm test')
    await withBash(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).not.toContain(PREFIX_ROW)
      expect(text).toContain("2. Yes, and don't ask again for npm install and npm test commands in")
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [
            { toolName: 'Bash', ruleContent: 'npm install:*' },
            { toolName: 'Bash', ruleContent: 'npm test:*' },
          ],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
    })
  })
})

describe('BashPermissionRequest — Yes, No, Esc and feedback', () => {
  test('Yes allows the input once, with no rule and no feedback', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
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
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc rejects with no feedback and calls both props', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on Yes takes feedback that reaches onAllow trimmed; the hint goes while it is open', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      await dialog.press(KEY.tab)
      await dialog.waitForText('and tell Claude what to do next')
      expect(dialog.frame()).not.toContain('Tab to amend')
      await dialog.type(' then run the tests ')
      await dialog.waitForText('then run the tests')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.feedback).toBe('then run the tests')
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on No takes feedback that reaches onReject trimmed', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('and tell Claude what to do differently')
      await dialog.type('use bun instead ')
      await dialog.waitForText('use bun instead')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('use bun instead')
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('the Tab hint shows only on Yes and No', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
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

describe('BashPermissionRequest — keybindings', () => {
  test('ctrl+d swaps the options for the decision debug view and back', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(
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
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      expect(dialog.frame()).not.toContain('debug info')
      await dialog.press(KEY.ctrlD)
      await dialog.waitForText('Behavior')
      expect(dialog.frame()).not.toContain('debug info')
    })
  })

  test('ctrl+e shows the explanation in place of the description and back', async () => {
    const explain = spyOn(permissionExplainer, 'generatePermissionExplanation').mockResolvedValue({
      riskLevel: 'LOW',
      explanation: 'Builds the project with npm.',
      reasoning: 'I need a fresh build before testing.',
      risk: 'Overwrites the build output',
    })
    try {
      const fake = await bashConfirm('npm run build')
      await withBash(fake, async dialog => {
        await dialog.press(KEY.ctrlE)
        await dialog.waitForText('Builds the project with npm.')
        const text = flat(dialog.frame())
        expect(text).toContain('I need a fresh build before testing.')
        expect(text).toContain('Low risk: Overwrites the build output')
        expect(text).toContain('ctrl+e to hide')
        expect(text).not.toContain('Runs the command for the test')
        expect(explain).toHaveBeenCalledTimes(1)
        expect(explain.mock.calls[0]?.[0]).toMatchObject({
          toolName: 'Bash',
          toolInput: { command: 'npm run build' },
          toolDescription: 'Runs the command for the test',
        })
        await dialog.press(KEY.ctrlE)
        await dialog.waitForText('ctrl+e to explain')
        expect(flat(dialog.frame())).toContain('Runs the command for the test')
      })
    } finally {
      explain.mockRestore()
    }
  })
})

describe('BashPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const toolUseContext = makeToolUseContext()
    const permissionResult = await decide('npm run build')
    const confirm = (toolUseID: string) =>
      fakeToolUseConfirm({ tool: BashTool, input: { command: 'npm run build' }, toolUseID, permissionResult })
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <BashPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const first = confirm('toolu_bash_a')
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })
      await dialog.rerender(node(confirm('toolu_bash_a'), dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      await dialog.rerender(node(confirm('toolu_bash_b'), dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })

  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the screen and the answer', async () => {
    const fake = await bashConfirm('npm run build')
    await withBash(fake, async dialog => {
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(dialog.promptCount()).toBe(1)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(prefixRule('npm run:*'))
    })
  })

  test('re-rendering a sed edit with the same props keeps the file-edit dialog', async () => {
    const file = join(workDir, 'again.ini')
    writeFileSync(file, 'k=BEFORE\n')
    const command = `sed -i 's/BEFORE/AFTER/' ${file}`
    const fake = fakeToolUseConfirm({ tool: BashTool, input: { command }, permissionResult: { behavior: 'ask', message: 'Allow?' } })
    const dialog = await mountBash(fake, { workingDirs: [workDir] })
    try {
      await dialog.waitForText('AFTER')
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toMatchObject({ command, _simulatedSedEdit: { filePath: file, newContent: 'k=AFTER\n' } })
    } finally {
      await dialog.cleanup()
    }
  })
})
