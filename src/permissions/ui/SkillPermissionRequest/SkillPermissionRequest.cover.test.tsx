// Cover for SkillPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which removes the unary-event object this dialog builds and hands
// usePermissionRequestLogging. Nothing here passes or asserts on that object:
// the suite pins what the `Use skill "<name>"?` dialog shows (the skill's own
// description from the permission metadata, the rule explanation), its options
// (the exact-skill row, the `<first word>:*` row only for a skill with
// arguments, both hidden under managed-only rules), what each choice and Esc
// hand to toolUseConfirm and the onDone / onReject props, the Tab feedback
// inputs, the empty name an input the schema rejects is shown with, the
// once-per-tool-use permissionPromptCount bump, and that an equal-props
// re-render (this file is React-Compiler output) keeps the screen and the
// answer. The logError call on that rejected input is not asserted: under
// `bun test` logError returns before recording anything.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness)
// with the real SkillTool. The permission result is built in the shape
// SkillTool.checkPermissions returns for an unapproved skill (`ask`, with the
// command object as metadata); producing it for real needs a loaded skill
// registry, which the dialog never consults.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache, setCachedSettingsForSource } from 'src/platform/settings/settingsCache.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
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
import { SkillPermissionRequest } from 'src/permissions/ui/SkillPermissionRequest/SkillPermissionRequest.js'
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { SkillTool } from 'src/tools/SkillTool/SkillTool.js'

const ALWAYS_ALLOW_RE = /Yes, and don.t ask again/

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'skill-request-cfg-')))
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

/** What SkillTool.checkPermissions returns for a skill no rule covers. */
function askFor(skill: string, description?: string): PermissionDecision {
  return {
    behavior: 'ask',
    message: `Execute skill: ${skill}`,
    decisionReason: undefined,
    metadata: description === undefined ? undefined : { command: { description } },
  } as PermissionDecision
}

function skillConfirm(
  opts: { input?: unknown; description?: string; toolUseID?: string; permissionResult?: PermissionDecision } = {},
): FakeConfirm {
  const input = opts.input ?? { skill: 'pdf extract', args: 'report.pdf' }
  const skill = (input as { skill?: unknown }).skill
  return fakeToolUseConfirm({
    tool: SkillTool,
    input,
    toolUseID: opts.toolUseID,
    permissionResult:
      opts.permissionResult ?? askFor(typeof skill === 'string' ? skill : '', opts.description ?? 'Pull text out of PDFs'),
  })
}

async function mountSkill(fake: FakeConfirm, workerBadge?: WorkerBadgeProps): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext()
  return mountDialog(
    ({ onDone, onReject }) => (
      <SkillPermissionRequest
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

async function withSkill(fake: FakeConfirm, run: (dialog: MountedDialog) => Promise<void>): Promise<void> {
  const dialog = await mountSkill(fake)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

describe('SkillPermissionRequest — what it shows', () => {
  test('a skill with arguments: title, description and an exact and a prefix option', async () => {
    const dialog = await mountSkill(skillConfirm(), { name: 'skiller', color: 'cyan' })
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Use skill "pdf extract"?')
      expect(text).toContain('@skiller')
      expect(text).toContain('Claude may use instructions, code, or files from this Skill.')
      expect(text).toContain('Pull text out of PDFs')
      expect(text).toContain('Do you want to proceed?')
      expect(text).toContain('1. Yes')
      expect(text).toContain(`2. Yes, and don't ask again for pdf extract in ${getOriginalCwd()}`)
      expect(text).toContain(`3. Yes, and don't ask again for pdf:* commands in ${getOriginalCwd()}`)
      expect(text).toContain('4. No')
      expect(text).toContain('Esc to cancel · Tab to amend')
    } finally {
      await dialog.cleanup()
    }
  })

  test('a one-word skill has no prefix option, and no metadata means no description', async () => {
    const fake = skillConfirm({ input: { skill: 'commit' }, permissionResult: askFor('commit') })
    await withSkill(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('Use skill "commit"?')
      expect(text).toContain(`2. Yes, and don't ask again for commit in ${getOriginalCwd()}`)
      expect(text).not.toContain('commands in')
      expect(text).toContain('3. No')
      expect(text).not.toContain('Pull text out of PDFs')
    })
  })

  test('the rule that asked is explained above the question', async () => {
    const permissionResult: PermissionDecision = {
      behavior: 'ask',
      message: 'Execute skill: commit',
      decisionReason: {
        type: 'rule',
        rule: { source: 'userSettings', ruleBehavior: 'ask', ruleValue: { toolName: 'Skill', ruleContent: 'commit' } },
      },
    }
    await withSkill(skillConfirm({ input: { skill: 'commit' }, permissionResult }), async dialog => {
      expect(flat(dialog.frame())).toContain('Permission rule Skill(commit) requires confirmation for this tool.')
    })
  })

  test('managed-only permission rules hide both always-allow options', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No')
      expect(text).not.toMatch(ALWAYS_ALLOW_RE)
      await dialog.press(KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
    })
  })

  test('an input the schema rejects is shown as an empty skill name', async () => {
    const fake = skillConfirm({ input: { skill: 42 }, permissionResult: askFor('') })
    await withSkill(fake, async dialog => {
      expect(flat(dialog.frame())).toContain('Use skill ""?')
    })
  })
})

describe('SkillPermissionRequest — choices', () => {
  test('Yes allows the input once, with no rule', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(fake.toolUseConfirm.input)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test('the exact option adds a rule for the whole skill string, in local settings', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'Skill', ruleContent: 'pdf extract' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('the prefix option adds a rule for the first word, in local settings', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'Skill', ruleContent: 'pdf:*' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('No rejects and calls both props', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc rejects with no feedback and calls both props', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on Yes takes feedback that reaches onAllow trimmed', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.press(KEY.tab)
      await dialog.waitForText('tell Claude what to do next')
      await dialog.type(' only page one ')
      await dialog.waitForText('only page one')
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.feedback).toBe('only page one')
      expect(call.updates).toEqual([])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Tab on No takes feedback that reaches onReject trimmed', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.down, KEY.tab)
      await dialog.waitForText('tell Claude what to do differently')
      await dialog.type('use the other skill ')
      await dialog.waitForText('use the other skill')
      await dialog.press(KEY.enter)
      expect(await waitForReject(fake, dialog)).toBe('use the other skill')
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })
})

describe('SkillPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const toolUseContext = makeToolUseContext()
    const first = skillConfirm({ toolUseID: 'toolu_skill_a' })
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <SkillPermissionRequest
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
      await dialog.rerender(node(skillConfirm({ toolUseID: 'toolu_skill_a' }), dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      await dialog.rerender(node(skillConfirm({ toolUseID: 'toolu_skill_b' }), dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })

  test('a re-render for another skill shows that skill and answers for it', async () => {
    const toolUseContext = makeToolUseContext()
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <SkillPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const first = skillConfirm()
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Esc to cancel',
    })
    try {
      const second = skillConfirm({ input: { skill: 'pdf merge' }, description: 'Join PDFs into one' })
      await dialog.rerender(node(second, dialog.onDone, dialog.onReject))
      await dialog.waitForText('Use skill "pdf merge"?')
      const text = flat(dialog.frame())
      expect(text).toContain('Join PDFs into one')
      expect(text).toContain(`2. Yes, and don't ask again for pdf merge in ${getOriginalCwd()}`)
      expect(text).toContain(`3. Yes, and don't ask again for pdf:* commands in ${getOriginalCwd()}`)
      expect(text).not.toContain('pdf extract')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(second, dialog)
      expect(call.updates).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Skill', ruleContent: 'pdf merge' }], behavior: 'allow', destination: 'localSettings' },
      ])
      expect(first.allowed).toEqual([])
    } finally {
      await dialog.cleanup()
    }
  })

  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the screen and the answer', async () => {
    const fake = skillConfirm()
    await withSkill(fake, async dialog => {
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(dialog.promptCount()).toBe(1)
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Skill', ruleContent: 'pdf:*' }], behavior: 'allow', destination: 'localSettings' },
      ])
    })
  })
})
