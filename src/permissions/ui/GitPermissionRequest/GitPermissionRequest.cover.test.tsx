// Cover for GitPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which removes the unary-event object this dialog hands
// usePermissionRequestLogging. Nothing here passes or asserts on that object.
// The suite pins: the title, every command of the batch on its own line, the
// rule explanation, the question, the options and the footer; the "don't ask
// again" row and what it saves — one `Bash(<first two words>:*)` rule per
// distinct prefix, in first-seen order, in local settings, however the command
// is spaced — and that the row is gone when there is no prefix to save (no
// commands, blank commands) or rules are managed-only; what Yes, No, Esc and
// the Tab feedback inputs hand to toolUseConfirm and the onDone / onReject
// props; the once-per-tool-use permissionPromptCount bump; and that a
// re-render for another batch shows and answers for that batch.
//
// Each permission result is the real one: the batch goes through
// hasPermissionsToUseTool → GitTool.checkPermissions → bashToolHasPermission
// with a rules table from BashTool's own permission harness. The two inputs
// with no prefix to save (no commands, blank commands) are allowed by that
// pipeline, so they reach the dialog here the way they would in a session:
// under a tool-wide `Git` ask rule. Managed-only rules are set in the policySettings slot of the settings
// cache; nothing is written. Every line of the dialog runs under `bun test`
// except the `: []` arm of the "don't ask again" case: the row that selects it
// is only offered when there is a prefix.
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
import { GitPermissionRequest } from 'src/permissions/ui/GitPermissionRequest/GitPermissionRequest.js'
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { AssistantMessage } from 'src/shared/types/message.js'
import {
  makePermissionContext,
  makeToolUseContext as makeCheckContext,
  type PermissionRules,
  resetPermissionState,
} from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import type { Tool } from 'src/tools/Tool.js'

const ALWAYS_ALLOW_RE = /Yes, and don.t ask again/

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'git-request-cfg-')))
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

const ASSISTANT = { message: { id: 'msg_git_dialog' } } as unknown as AssistantMessage

// GitTool's progress renderer takes GitProgressMessage[], narrower than the
// generic Tool's, so tsc refuses it where a Tool is expected (GitTool.test.ts
// widens it the same way).
const GIT_AS_TOOL = GitTool as unknown as Tool

type GitInput = { commands?: string[] }

/** The decision the permission pipeline hands the dialog for this batch. */
async function decide(input: GitInput, rules: PermissionRules = {}): Promise<PermissionDecision> {
  const decision = await hasPermissionsToUseTool(
    GIT_AS_TOOL,
    input,
    makeCheckContext(makePermissionContext(rules)),
    ASSISTANT,
    'toolu_git_decide',
  )
  if (decision.behavior !== 'ask') throw new Error(`expected an ask for ${JSON.stringify(input)}, got ${decision.behavior}`)
  return decision
}

async function gitConfirm(
  commands: string[],
  opts: { rules?: PermissionRules; toolUseID?: string } = {},
): Promise<FakeConfirm> {
  return confirmFor({ commands }, opts)
}

async function confirmFor(
  input: GitInput,
  opts: { rules?: PermissionRules; toolUseID?: string } = {},
): Promise<FakeConfirm> {
  return fakeToolUseConfirm({
    tool: GitTool,
    input,
    toolUseID: opts.toolUseID,
    permissionResult: await decide(input, opts.rules),
  })
}

/** What a tool-wide `Git` ask rule makes the pipeline ask about. */
const ASK_GIT: PermissionRules = { ask: ['Git'] }

function gitNode(fake: FakeConfirm, onDone: () => void, onReject: () => void, workerBadge?: WorkerBadgeProps) {
  return (
    <GitPermissionRequest
      toolUseConfirm={fake.toolUseConfirm}
      toolUseContext={makeToolUseContext()}
      onDone={onDone}
      onReject={onReject}
      verbose={false}
      workerBadge={workerBadge}
    />
  )
}

async function mountGit(fake: FakeConfirm, workerBadge?: WorkerBadgeProps): Promise<MountedDialog> {
  return mountDialog(({ onDone, onReject }) => gitNode(fake, onDone, onReject, workerBadge), {
    readyText: 'Esc to cancel',
  })
}

async function withGit(fake: FakeConfirm, run: (dialog: MountedDialog) => Promise<void>): Promise<void> {
  const dialog = await mountGit(fake)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

function bashRules(...ruleContents: string[]): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: ruleContents.map(ruleContent => ({ toolName: 'Bash', ruleContent })),
      behavior: 'allow',
      destination: 'localSettings',
    },
  ]
}

/** The frame's lines, trimmed: each command is a line of its own. */
function lines(frame: string): string[] {
  return frame.split('\n').map(line => line.trim())
}

describe('GitPermissionRequest — what it shows', () => {
  test('title, each command on its own line, the question, three options and the footer', async () => {
    const commands = ['git push origin main', 'gh pr create --fill']
    const dialog = await mountGit(await gitConfirm(commands), { name: 'builder', color: 'blue' })
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Git · @builder')
      const shown = lines(dialog.frame())
      expect(shown).toContain('git push origin main')
      expect(shown).toContain('gh pr create --fill')
      expect(text.indexOf('git push origin main')).toBeLessThan(text.indexOf('gh pr create --fill'))
      // Bash's own reason for the first command that asks.
      expect(text).toContain('This command requires approval')
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain('1. Yes')
      expect(text).toContain(`2. Yes, and don't ask again for git push, gh pr commands in ${getOriginalCwd()}`)
      expect(text).toContain('3. No')
      expect(text).toContain('Esc to cancel · Tab to amend')
      expect(text.indexOf('gh pr create --fill')).toBeLessThan(text.indexOf('Do you want to proceed?'))
    } finally {
      await dialog.cleanup()
    }
  })

  test('commands that share a prefix offer it once, in first-seen order', async () => {
    const fake = await gitConfirm(['git push origin main', 'git fetch --all --prune', 'git push --tags'])
    await withGit(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('git push --tags')
      expect(text).toContain(`don't ask again for git push, git fetch commands in`)
    })
  })

  test('the prefix is the first two words however the command is spaced', async () => {
    const fake = await gitConfirm(['   git    push   origin   main  '])
    await withGit(fake, async dialog => {
      expect(flat(dialog.frame())).toContain(`don't ask again for git push commands in`)
    })
  })

  test('an ask rule that matched is explained above the question', async () => {
    const fake = await gitConfirm(['git push origin main'], { rules: { ask: ['Bash(git push:*)'] } })
    await withGit(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule Bash(git push:*) requires confirmation for this tool.')
      expect(text).toContain('/permissions to update rules')
      expect(text.indexOf('requires confirmation')).toBeLessThan(text.indexOf('Do you want to proceed?'))
    })
  })

  test('a batch too long to check command by command says so, and still lists every command', async () => {
    const commands = Array.from({ length: 51 }, (_, i) => `git push origin topic-${i}`)
    const fake = await gitConfirm(commands)
    await withGit(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Batch has 51 commands, too many to safety-check individually')
      expect(text).toContain('git push origin topic-0 ')
      expect(text).toContain('git push origin topic-50 ')
      expect(text).toContain(`don't ask again for git push commands in`)
    })
  })

  test('managed-only permission rules hide the always-allow option', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = await gitConfirm(['git push origin main'])
    await withGit(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
    })
  })

  test('with no commands there is no prefix to save, so only Yes and No', async () => {
    const input: GitInput = {}
    const fake = await confirmFor(input, { rules: ASK_GIT })
    await withGit(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Permission rule Git requires confirmation for this tool.')
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(input)
      expect(call.updates).toEqual([])
    })
  })

  test('blank commands give no prefix either', async () => {
    const fake = await confirmFor({ commands: ['', '   '] }, { rules: ASK_GIT })
    await withGit(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
    })
  })
})

describe('GitPermissionRequest — choices', () => {
  test('Yes allows the input once, with no rule and no feedback', async () => {
    const fake = await gitConfirm(['git push origin main'])
    await withGit(fake, async dialog => {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(fake.toolUseConfirm.input)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(fake.rejected).toEqual([])
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test("don't ask again saves one Bash prefix rule per distinct prefix, in local settings", async () => {
    const fake = await gitConfirm(['git push origin main', 'gh pr create --fill', 'git push --tags'])
    await withGit(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(fake.toolUseConfirm.input)
      expect(call.updates).toEqual(bashRules('git push:*', 'gh pr:*'))
      expect(call.feedback).toBeUndefined()
      expect(fake.allowed).toHaveLength(1)
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test("don't ask again on an oddly spaced command saves the two-word prefix", async () => {
    const fake = await gitConfirm(['   git    push   origin   main  '])
    await withGit(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual(bashRules('git push:*'))
    })
  })

  test('No rejects with no feedback and calls both props', async () => {
    const fake = await gitConfirm(['git push origin main'])
    await withGit(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc rejects with no feedback and calls both props', async () => {
    const fake = await gitConfirm(['git push origin main'])
    await withGit(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on Yes takes feedback that reaches onAllow trimmed', async () => {
    const fake = await gitConfirm(['git push origin main'])
    await withGit(fake, async dialog => {
      await dialog.press(KEY.tab)
      await dialog.waitForText('tell Claude what to do next')
      await dialog.type(' then open the PR ')
      await dialog.waitForText('then open the PR')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.feedback).toBe('then open the PR')
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on No takes feedback that reaches onReject trimmed', async () => {
    const fake = await gitConfirm(['git push origin main'])
    await withGit(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('tell Claude what to do differently')
      await dialog.type('push to a branch ')
      await dialog.waitForText('push to a branch')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('push to a branch')
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })
})

describe('GitPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const commands = ['git push origin main']
    const permissionResult = await decide({ commands })
    const confirm = (toolUseID: string) =>
      fakeToolUseConfirm({ tool: GitTool, input: { commands }, toolUseID, permissionResult })
    const first = confirm('toolu_git_a')
    const dialog = await mountDialog(({ onDone, onReject }) => gitNode(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })
      await dialog.rerender(gitNode(confirm('toolu_git_a'), dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      await dialog.rerender(gitNode(confirm('toolu_git_b'), dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })

  test('a re-render for another batch shows that batch and saves its prefixes', async () => {
    const first = await gitConfirm(['git push origin main'])
    const dialog = await mountDialog(({ onDone, onReject }) => gitNode(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      const second = await gitConfirm(['gh release create v1.0.0'], { toolUseID: 'toolu_git_second' })
      await dialog.rerender(gitNode(second, dialog.onDone, dialog.onReject))
      await dialog.waitForText('gh release create v1.0.0')
      const text = flat(dialog.frame())
      expect(text).toContain(`don't ask again for gh release commands in`)
      expect(text).not.toContain('git push origin main')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(second, dialog)
      expect(call.updates).toEqual(bashRules('gh release:*'))
      expect(first.allowed).toEqual([])
    } finally {
      await dialog.cleanup()
    }
  })
})
