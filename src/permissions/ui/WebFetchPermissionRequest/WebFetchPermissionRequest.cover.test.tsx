// Cover for WebFetchPermissionRequest.tsx, written ahead of the slice-ownership
// refactor (.claudin/plans/sprightly-humming-aurora.md, "CompletionType"),
// which removes the unary-event object this dialog builds and hands
// usePermissionRequestLogging. Nothing here passes or asserts on that object:
// the suite pins what the "Fetch" dialog shows (the URL, with the prompt when
// verbose; the description; the rule explanation), its options (the
// per-domain row named after the URL's host, hidden under managed-only rules),
// what each choice and Esc hand to toolUseConfirm and the onDone / onReject
// props — the `domain:<host>` rule, and the `input:` rule an input the schema
// rejects falls back to — the once-per-tool-use permissionPromptCount bump,
// and that an equal-props re-render (this file is React-Compiler output) keeps
// the screen and the answer.
//
// Mounted on a real Ink root (FilePermissionDialog/__testutils__/fileDialogHarness)
// with the real WebFetchTool. Not reachable: the `catch` of
// inputToPermissionRuleContent — an input the schema accepts carries a URL
// `new URL` parses, and one it rejects never reaches `new URL`.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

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
import { WebFetchPermissionRequest } from 'src/permissions/ui/WebFetchPermissionRequest/WebFetchPermissionRequest.js'
import type { WorkerBadgeProps } from 'src/permissions/ui/WorkerBadge.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { WebFetchTool } from 'src/tools/WebFetchTool/WebFetchTool.js'

const DOMAIN_ROW_RE = /Yes, and don.t ask again for/

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'webfetch-request-cfg-')))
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

const DOCS_URL = 'https://docs.example.com/guide/start?x=1'

function fetchConfirm(
  opts: {
    input?: Record<string, unknown>
    toolUseID?: string
    permissionResult?: PermissionDecision
  } = {},
): FakeConfirm {
  return fakeToolUseConfirm({
    tool: WebFetchTool,
    input: opts.input ?? { url: DOCS_URL, prompt: 'summarize the setup steps' },
    description: 'Claude wants to fetch content from docs.example.com',
    toolUseID: opts.toolUseID,
    permissionResult: opts.permissionResult,
  })
}

async function mountFetch(
  fake: FakeConfirm,
  opts: { verbose?: boolean; workerBadge?: WorkerBadgeProps } = {},
): Promise<MountedDialog> {
  const toolUseContext = makeToolUseContext()
  return mountDialog(
    ({ onDone, onReject }) => (
      <WebFetchPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={opts.verbose ?? false}
        workerBadge={opts.workerBadge}
      />
    ),
    { readyText: 'Do you want to allow Claude to fetch this content?' },
  )
}

async function withFetch(fake: FakeConfirm, run: (dialog: MountedDialog) => Promise<void>): Promise<void> {
  const dialog = await mountFetch(fake)
  try {
    await run(dialog)
  } finally {
    await dialog.cleanup()
  }
}

describe('WebFetchPermissionRequest — what it shows', () => {
  test('title, the URL, the description, the question and three options', async () => {
    const dialog = await mountFetch(fetchConfirm(), { workerBadge: { name: 'fetcher', color: 'green' } })
    try {
      const text = flat(dialog.frame())
      expect(text).toContain('Fetch')
      expect(text).toContain('@fetcher')
      expect(text).toContain(DOCS_URL)
      expect(text).not.toContain('summarize the setup steps')
      expect(text).toContain('Claude wants to fetch content from docs.example.com')
      expect(text).toContain('1. Yes')
      expect(text).toContain("2. Yes, and don't ask again for docs.example.com")
      expect(text).toContain('3. No, and tell Claude what to do differently (esc)')
    } finally {
      await dialog.cleanup()
    }
  })

  test('verbose shows the prompt beside the URL', async () => {
    const dialog = await mountFetch(fetchConfirm(), { verbose: true })
    try {
      expect(flat(dialog.frame())).toContain(`url: "${DOCS_URL}", prompt: "summarize the setup steps"`)
    } finally {
      await dialog.cleanup()
    }
  })

  test('the rule that asked is explained above the question', async () => {
    const permissionResult: PermissionDecision = {
      behavior: 'ask',
      message: 'Allow?',
      decisionReason: {
        type: 'rule',
        rule: {
          source: 'projectSettings',
          ruleBehavior: 'ask',
          ruleValue: { toolName: 'WebFetch', ruleContent: 'domain:docs.example.com' },
        },
      },
    }
    await withFetch(fetchConfirm({ permissionResult }), async dialog => {
      expect(flat(dialog.frame())).toContain(
        'Permission rule WebFetch(domain:docs.example.com) requires confirmation for this tool.',
      )
    })
  })

  test('managed-only permission rules hide the per-domain option', async () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const fake = fetchConfirm()
    await withFetch(fake, async dialog => {
      const text = flat(dialog.frame())
      expect(text).toContain('1. Yes')
      expect(text).toContain('2. No, and tell Claude what to do differently (esc)')
      expect(text).not.toMatch(DOMAIN_ROW_RE)
      await dialog.press(KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
    })
  })
})

describe('WebFetchPermissionRequest — choices', () => {
  test('Yes allows the input once, with no rule', async () => {
    const fake = fetchConfirm()
    await withFetch(fake, async dialog => {
      await dialog.press(KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.input).toBe(fake.toolUseConfirm.input)
      expect(call.updates).toEqual([])
      expect(call.feedback).toBeUndefined()
      expect(dialog.doneCount()).toBe(1)
      expect(dialog.rejectPropCount()).toBe(0)
    })
  })

  test('the per-domain option adds a domain rule for the host, in local settings', async () => {
    const fake = fetchConfirm()
    await withFetch(fake, async dialog => {
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'WebFetch', ruleContent: 'domain:docs.example.com' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('an input the schema rejects gets an input: rule instead of a domain rule', async () => {
    // WebFetch's schema is strict: an extra key fails safeParse, and the rule
    // content falls back to the input's string form.
    const fake = fetchConfirm({ input: { url: DOCS_URL, prompt: 'p', extra: true } })
    await withFetch(fake, async dialog => {
      expect(flat(dialog.frame())).toContain("Yes, and don't ask again for docs.example.com")
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'WebFetch', ruleContent: 'input:[object Object]' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
    })
  })

  test('No rejects with no feedback and calls both props', async () => {
    const fake = fetchConfirm()
    await withFetch(fake, async dialog => {
      await dialog.press(KEY.down, KEY.down, KEY.enter)
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })

  test('Esc answers No', async () => {
    const fake = fetchConfirm()
    await withFetch(fake, async dialog => {
      await dialog.pressEscape()
      expect(await waitForReject(fake, dialog)).toBeUndefined()
      expect(fake.rejected).toHaveLength(1)
      expect(fake.allowed).toEqual([])
      expect(dialog.rejectPropCount()).toBe(1)
      expect(dialog.doneCount()).toBe(1)
    })
  })
})

describe('WebFetchPermissionRequest — lifetime', () => {
  test('the prompt count goes up once per tool use, not once per render', async () => {
    const toolUseContext = makeToolUseContext()
    const first = fetchConfirm({ toolUseID: 'toolu_fetch_a' })
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <WebFetchPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Do you want to allow Claude to fetch this content?',
    })
    try {
      await waitForCondition(() => dialog.promptCount() === 1, { label: 'the first prompt count' })
      await dialog.rerender(node(fetchConfirm({ toolUseID: 'toolu_fetch_a' }), dialog.onDone, dialog.onReject))
      await Bun.sleep(50)
      expect(dialog.promptCount()).toBe(1)
      await dialog.rerender(node(fetchConfirm({ toolUseID: 'toolu_fetch_b' }), dialog.onDone, dialog.onReject))
      await waitForCondition(() => dialog.promptCount() === 2, { label: 'the second prompt count' })
    } finally {
      await dialog.cleanup()
    }
  })

  test('a re-render for another URL shows that host and answers for it', async () => {
    const toolUseContext = makeToolUseContext()
    const node = (fake: FakeConfirm, onDone: () => void, onReject: () => void) => (
      <WebFetchPermissionRequest
        toolUseConfirm={fake.toolUseConfirm}
        toolUseContext={toolUseContext}
        onDone={onDone}
        onReject={onReject}
        verbose={false}
        workerBadge={undefined}
      />
    )
    const first = fetchConfirm()
    const dialog = await mountDialog(({ onDone, onReject }) => node(first, onDone, onReject), {
      readyText: 'Do you want to allow Claude to fetch this content?',
    })
    try {
      const second = fetchConfirm({ input: { url: 'https://api.example.org/v1', prompt: 'list endpoints' } })
      await dialog.rerender(node(second, dialog.onDone, dialog.onReject))
      await dialog.waitForText("Yes, and don't ask again for api.example.org")
      const text = flat(dialog.frame())
      expect(text).toContain('https://api.example.org/v1')
      expect(text).toContain('3. No, and tell Claude what to do differently (esc)')
      expect(text).not.toContain('docs.example.com/guide')
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(second, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'WebFetch', ruleContent: 'domain:api.example.org' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
      expect(first.allowed).toEqual([])
    } finally {
      await dialog.cleanup()
    }
  })

  // React-Compiler output: an equal-props re-render reads every memo slot back.
  test('re-rendering with the same props keeps the screen and the answer', async () => {
    const fake = fetchConfirm()
    await withFetch(fake, async dialog => {
      const before = dialog.frame()
      await dialog.rerenderSame()
      expect(dialog.frame()).toBe(before)
      expect(dialog.promptCount()).toBe(1)
      await dialog.press(KEY.down, KEY.enter)
      const call = await waitForAllow(fake, dialog)
      expect(call.updates).toEqual([
        {
          type: 'addRules',
          rules: [{ toolName: 'WebFetch', ruleContent: 'domain:docs.example.com' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ])
    })
  })
})
