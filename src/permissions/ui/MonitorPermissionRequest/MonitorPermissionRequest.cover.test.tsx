// Cover for MonitorPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which removes the unary-event object this dialog hands
// usePermissionRequestLogging. Nothing here passes or asserts on that object.
// The suite pins, for both tools the dialog serves (Monitor, and WaitFor,
// which shares it): the title and the `<label>(<source>)` line, with the label
// taken from the tool's userFacingName and the source from monitorSource
// (a command, `websocket <url>`, `mcp event <server>/<event>`), a WaitFor
// setup joined ahead of its poll; the description under it; the rule
// explanation; the options — the "don't ask
// again" row only for a command source and only when rules are not
// managed-only; what it saves (a Bash rule for the first two words of the
// command, in local settings, or nothing for a blank command); what Yes, No,
// Esc and the Tab feedback inputs hand to toolUseConfirm and the onDone /
// onReject props; and the once-per-tool-use permissionPromptCount bump.
//
// Each permission result is the real one: the input goes through
// hasPermissionsToUseTool → MonitorTool / WaitForTool.checkPermissions, which
// delegate a command to bashToolHasPermission, with a rules table from
// BashTool's own permission harness. A blank command is allowed by that
// pipeline, so it reaches the dialog here the way it would in a session: under
// a tool-wide `Monitor` ask rule. Managed-only rules are set in the
// policySettings slot of the settings cache; nothing is written. Every line of
// the dialog runs under `bun test`.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache, setCachedSettingsForSource } from 'src/platform/settings/settingsCache.js'
import { hasPermissionsToUseTool } from 'src/permissions/permissions.js'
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
import { MonitorPermissionRequest } from 'src/permissions/ui/MonitorPermissionRequest/MonitorPermissionRequest.js'
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { AssistantMessage } from 'src/shared/types/message.js'
import {
  makePermissionContext,
  makeToolUseContext as makeCheckContext,
  type PermissionRules,
  resetPermissionState,
} from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { MonitorTool } from 'src/tools/MonitorTool/MonitorTool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

const ALWAYS_ALLOW_RE = /Yes, and don.t ask again/

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'monitor-request-cfg-')))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterEach(() => {
  resetPermissionState()
  resetSettingsCache()
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

const ASSISTANT = { message: { id: 'msg_monitor_dialog' } } as unknown as AssistantMessage

type ShellDelegateTool = typeof MonitorTool | typeof WaitForTool

type MonitorInput = {
  command?: string
  ws?: { url: string }
  mcp_event?: { server: string; event: string; args?: Record<string, unknown> }
  description: string
}

type WaitForInput = { command: string; setup?: string; until?: string; description: string }

const DEV_SERVER: MonitorInput = { command: 'npm run dev -- --port 3000', description: 'dev server errors' }

/** The decision the permission pipeline hands the dialog for this input. */
async function decide(
  tool: ShellDelegateTool,
  input: MonitorInput | WaitForInput,
  rules: PermissionRules,
): Promise<PermissionDecision> {
  const decision = await hasPermissionsToUseTool(
    tool,
    input,
    makeCheckContext(makePermissionContext(rules)),
    ASSISTANT,
    'toolu_monitor_decide',
  )
  if (decision.behavior !== 'ask') throw new Error(`expected an ask for ${JSON.stringify(input)}, got ${decision.behavior}`)
  return decision
}

async function confirmFor(
  input: MonitorInput | WaitForInput,
  opts: { tool?: ShellDelegateTool; rules?: PermissionRules; toolUseID?: string } = {},
): Promise<FakeConfirm> {
  const tool = opts.tool ?? MonitorTool
  return fakeToolUseConfirm({
    tool,
    input,
    toolUseID: opts.toolUseID,
    permissionResult: await decide(tool, input, opts.rules ?? {}),
  })
}

function monitorNode(fake: FakeConfirm, onDone: () => void, onReject: () => void, workerBadge?: WorkerBadgeProps) {
  return (
    <MonitorPermissionRequest
      toolUseConfirm={fake.toolUseConfirm}
      toolUseContext={makeToolUseContext()}
      onDone={onDone}
      onReject={onReject}
      verbose={false}
      workerBadge={workerBadge}
    />
  )
}

async function mountMonitor(fake: FakeConfirm, workerBadge?: WorkerBadgeProps): Promise<MountedDialog> {
  return mountDialog(({ onDone, onReject }) => monitorNode(fake, onDone, onReject, workerBadge), {
    readyText: 'Esc to cancel',
  })
}

async function withMonitor(fake: FakeConfirm, run: (dialog: MountedDialog) => Promise<void>): Promise<void> {
  const dialog = await mountMonitor(fake)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

function bashRule(ruleContent: string): PermissionUpdate[] {
  return [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent }], behavior: 'allow', destination: 'localSettings' }]
}

/** The frame's lines, trimmed. */
function lines(frame: string): string[] {
  return frame.split('\n').map(line => line.trim())
}

describe('MonitorPermissionRequest — a Monitor command', () => {
  test('title, the source line, the description, the explanation, three options and the footer', async () => {
    const dialog = await mountMonitor(await confirmFor(DEV_SERVER), { name: 'watcher', color: 'blue' })
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Monitor · @watcher')
      const shown = lines(dialog.frame())
      expect(shown).toContain('Monitor(npm run dev -- --port 3000)')
      expect(shown).toContain('dev server errors')
      expect(text.indexOf('Monitor(npm run dev')).toBeLessThan(text.indexOf('dev server errors'))
      expect(text).toContain('This command requires approval')
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain('1. Yes')
      expect(text).toContain(`2. Yes, and don't ask again for Monitor commands in ${getOriginalCwd()}`)
      expect(text).toContain('3. No')
      expect(text).toContain('Esc to cancel · Tab to amend')
    } finally {
      await dialog.cleanup()
    }
  })

  test("don't ask again saves a Bash rule for the first two words, in local settings", async () => {
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(fake.toolUseConfirm.input)
      expect(call.updates).toEqual(bashRule('npm run:*'))
      expect(call.feedback).toBeUndefined()
      expect(fake.rejected).toEqual([])
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test("don't ask again on a compound command saves a rule for each part, so the same command stops asking", async () => {
    const input: MonitorInput = { command: 'docker compose up && npm run dev', description: 'stack logs' }
    const fake = await confirmFor(input)
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [
            { toolName: 'Bash', ruleContent: 'docker compose:*' },
            { toolName: 'Bash', ruleContent: 'npm run:*' },
          ],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
      const again = await hasPermissionsToUseTool(
        MonitorTool,
        input,
        makeCheckContext(makePermissionContext({ allow: ['Bash(docker compose:*)', 'Bash(npm run:*)'] })),
        ASSISTANT,
        'toolu_monitor_decide',
      )
      expect(again.behavior).toBe('allow')
    })
  })

  test("don't ask again on a command with no safe prefix saves that command, not its first two words", async () => {
    const fake = await confirmFor({ command: 'python3 -m http.server 8000', description: 'static server' })
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(bashRule('python3 -m http.server 8000'))
    })
  })

  test('the saved prefix ignores leading and repeated whitespace; the line shows the command as given', async () => {
    const fake = await confirmFor({ command: '  npm   run dev -- --port 3000', description: 'dev server errors' })
    await withMonitor(fake, async dialog => {
      expect(dialog.frame()).toContain('Monitor(  npm   run dev -- --port 3000)')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(bashRule('npm run:*'))
    })
  })

  test('a blank command is still offered the row, and choosing it saves no rule', async () => {
    const input: MonitorInput = { command: '   ', description: 'nothing to run' }
    const fake = await confirmFor(input, { rules: { ask: ['Monitor'] } })
    await withMonitor(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule Monitor requires confirmation for this tool.')
      expect(text).toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('an ask rule decides with no suggestion, so the row falls back to a Bash rule for the first two words', async () => {
    const fake = await confirmFor(DEV_SERVER, { rules: { ask: ['Monitor'] } })
    expect('suggestions' in fake.toolUseConfirm.permissionResult ? fake.toolUseConfirm.permissionResult.suggestions : undefined).toBeUndefined()
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(bashRule('npm run:*'))
    })
  })

  test('managed-only permission rules hide the always-allow option', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
    })
  })
})

describe('MonitorPermissionRequest — socket and event sources', () => {
  test('a WebSocket shows its URL and is offered only Yes and No', async () => {
    const input: MonitorInput = { ws: { url: 'wss://feed.example.com/live' }, description: 'price ticks' }
    const fake = await confirmFor(input)
    await withMonitor(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(lines(dialog.frame())).toContain('Monitor(websocket wss://feed.example.com/live)')
      expect(text).toContain('price ticks')
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual([])
    })
  })

  test('an MCP event shows server/event and is offered only Yes and No', async () => {
    const input: MonitorInput = { mcp_event: { server: 'notes', event: 'changed' }, description: 'note edits' }
    const fake = await confirmFor(input)
    await withMonitor(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(lines(dialog.frame())).toContain('Monitor(mcp event notes/changed)')
      expect(text).toContain('note edits')
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('with no description only the source line is shown', async () => {
    const input: MonitorInput = { ws: { url: 'wss://feed.example.com/live' }, description: '' }
    const fake = await confirmFor(input)
    await withMonitor(fake, async dialog => {
      const shown = lines(dialog.frame())
      const at = shown.indexOf('Monitor(websocket wss://feed.example.com/live)')
      expect(at).toBeGreaterThan(-1)
      expect(shown[at + 1]).toBe('')
      expect(shown[at + 2]).toBe('Do you want to proceed?')
    })
  })
})

describe('MonitorPermissionRequest — WaitFor shares the dialog', () => {
  test('the label is the tool’s own, in the title, the source line and the row', async () => {
    const input: WaitForInput = { command: 'tmux capture-pane -t s -p', until: 'Ready', description: 'the server is ready' }
    const fake = await confirmFor(input, { tool: WaitForTool })
    await withMonitor(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(lines(dialog.frame())).toContain('Wait(tmux capture-pane -t s -p)')
      expect(text).toContain('the server is ready')
      expect(text).toContain(`2. Yes, and don't ask again for Wait commands in ${getOriginalCwd()}`)
      expect(text).not.toContain('Monitor')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual(bashRule('tmux capture-pane:*'))
    })
  })

  test('a setup command shows ahead of the poll, joined the way the Bash rules judged them', async () => {
    const input: WaitForInput = {
      setup: "tmux send-keys -t s 'npm start' Enter",
      command: 'tmux capture-pane -t s -p',
      until: 'Ready',
      description: 'the server is ready',
    }
    const fake = await confirmFor(input, { tool: WaitForTool })
    await withMonitor(fake, async dialog => {
      expect(lines(dialog.frame())).toContain("Wait(tmux send-keys -t s 'npm start' Enter && tmux capture-pane -t s -p)")
    })
  })

  test("don't ask again with a setup saves the rules the Bash check suggested, so the same wait stops asking", async () => {
    const input: WaitForInput = {
      setup: "tmux send-keys -t s 'npm start' Enter",
      command: 'tmux capture-pane -t s -p',
      until: 'Ready',
      description: 'the server is ready',
    }
    const fake = await confirmFor(input, { tool: WaitForTool })
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      const saved = call.updates.flatMap(update =>
        update.type === 'addRules' ? update.rules.map(rule => `${rule.toolName}(${rule.ruleContent})`) : [],
      )
      expect(saved).toEqual(['Bash(tmux send-keys:*)', 'Bash(tmux capture-pane:*)'])
      const again = await hasPermissionsToUseTool(
        WaitForTool,
        input,
        makeCheckContext(makePermissionContext({ allow: saved })),
        ASSISTANT,
        'toolu_monitor_decide',
      )
      expect(again.behavior).toBe('allow')
    })
  })

  test("don't ask again with a file-writing setup saves a rule, never the session's mode or directories", async () => {
    // For `touch`, the Bash check suggests switching the session to acceptEdits
    // and adding the directory, not a rule. The row promises a rule for Wait
    // commands; it must not change the permission mode behind it.
    const input: WaitForInput = { setup: 'touch ready.txt', command: 'ls ready.txt', until: 'ready', description: 'the file' }
    const fake = await confirmFor(input, { tool: WaitForTool })
    const suggested = 'suggestions' in fake.toolUseConfirm.permissionResult ? fake.toolUseConfirm.permissionResult.suggestions : []
    expect((suggested ?? []).map(update => update.type).sort()).toEqual(['addDirectories', 'setMode'])
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(bashRule('ls ready.txt:*'))
    })
  })
})

describe('MonitorPermissionRequest — Yes, No, Esc and feedback', () => {
  test('Yes allows the input once, with no rule and no feedback', async () => {
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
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
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc rejects with no feedback and calls both props', async () => {
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on Yes takes feedback that reaches onAllow trimmed', async () => {
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.tab)
      await dialog.waitForText('tell Claude what to do next')
      await dialog.type(' only report crashes ')
      await dialog.waitForText('only report crashes')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.feedback).toBe('only report crashes')
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on No takes feedback that reaches onReject trimmed', async () => {
    const fake = await confirmFor(DEV_SERVER)
    await withMonitor(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('tell Claude what to do differently')
      await dialog.type('use the log file ')
      await dialog.waitForText('use the log file')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('use the log file')
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })
})

describe('MonitorPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const permissionResult = await decide(MonitorTool, DEV_SERVER, {})
    const confirm = (toolUseID: string) =>
      fakeToolUseConfirm({ tool: MonitorTool, input: DEV_SERVER, toolUseID, permissionResult })
    const first = confirm('toolu_monitor_a')
    const dialog = await mountDialog(({ onDone, onReject }) => monitorNode(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })
      await dialog.rerender(monitorNode(confirm('toolu_monitor_a'), dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      await dialog.rerender(monitorNode(confirm('toolu_monitor_b'), dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })
})
