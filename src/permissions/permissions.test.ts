import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { z } from 'zod/v4'

import {
  getEmptyToolPermissionContext,
  type Tool,
  type ToolPermissionContext,
  type ToolUseContext,
} from 'src/tools/Tool.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import {
  checkRuleBasedPermissions,
  hasPermissionsToUseTool,
  planModeDefersToClassifier,
} from 'src/permissions/permissions.js'
import type { PermissionResult } from 'src/permissions/PermissionResult.js'

type FakeToolOpts = {
  name: string
  isReadOnly?: boolean
  checkPermissions?: PermissionResult
  requiresUserInteraction?: boolean
}

function fakeTool(opts: FakeToolOpts): Tool {
  const inputSchema = z.object({ path: z.string().optional() })
  return {
    name: opts.name,
    inputSchema,
    async checkPermissions() {
      return (
        opts.checkPermissions ?? {
          behavior: 'passthrough',
          message: '',
        }
      )
    },
    isReadOnly: () => opts.isReadOnly ?? false,
    requiresUserInteraction: opts.requiresUserInteraction
      ? () => true
      : undefined,
    isEnabled: () => true,
    isConcurrencySafe: () => true,
    async description() {
      return ''
    },
    async call() {
      throw new Error('not called in tests')
    },
  } as unknown as Tool
}

function makeContext(
  permissionContextOverrides: Partial<ToolPermissionContext> = {},
): ToolUseContext {
  const toolPermissionContext: ToolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    ...permissionContextOverrides,
  }
  return {
    abortController: new AbortController(),
    options: {
      isNonInteractiveSession: false,
    },
    getAppState() {
      return { toolPermissionContext }
    },
    setAppState() {},
  } as unknown as ToolUseContext
}

const FAKE_ASSISTANT_MSG = {
  message: { id: 'msg_test_id' },
} as unknown as Parameters<typeof hasPermissionsToUseTool>[3]

async function callGate(
  tool: Tool,
  context: ToolUseContext,
  input: Record<string, unknown> = {},
) {
  return hasPermissionsToUseTool(
    tool,
    input,
    context,
    FAKE_ASSISTANT_MSG,
    'tool_use_test',
  )
}

describe('plan mode hard gate', () => {
  test('1. denies non-readonly tool with passthrough checkPermissions', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    if (result.behavior !== 'deny') throw new Error('expected deny')
    expect(result.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
    // Not snapshotted: the message names the session's plan file, whose path
    // (project dir + random slug) differs per machine and per run.
    expect(result.message).toStartWith(
      'Plan mode is active. Tool FileEdit is not read-only and cannot run until you call ExitPlanMode.',
    )
    expect(result.message).toMatch(
      /Only the plan file \(.+\.md\) may be edited\.$/,
    )
  })

  test('2. allows when tool.checkPermissions already returned allow (plan file path)', async () => {
    const tool = fakeTool({
      name: 'FileWrite',
      isReadOnly: false,
      checkPermissions: {
        behavior: 'allow',
        updatedInput: {},
        decisionReason: { type: 'other', reason: 'plan file' },
      },
    })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).toBe('allow')
  })

  test('3. read-only tool passes the gate (falls through to default ask)', async () => {
    const tool = fakeTool({ name: 'Grep', isReadOnly: true })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).not.toBe('deny')
  })

  test('4. denies Bash (non-readonly) even with readonly-looking command', async () => {
    const tool = fakeTool({ name: 'Bash', isReadOnly: false })
    const result = await callGate(
      tool,
      makeContext({ mode: 'plan' }),
      { command: 'ls' },
    )
    expect(result.behavior).toBe('deny')
  })

  test('5. inherited bypass (plan + isBypassPermissionsModeAvailable) allows non-readonly tools', async () => {
    const tool = fakeTool({ name: 'FileWrite', isReadOnly: false })
    const result = await callGate(
      tool,
      makeContext({
        mode: 'plan',
        isBypassPermissionsModeAvailable: true,
      }),
    )
    expect(result.behavior).toBe('allow')
    expect(result.decisionReason).toMatchObject({ type: 'mode', mode: 'plan' })
  })

  test('6. ExitPlanMode itself is not blocked by the gate', async () => {
    const tool = fakeTool({
      name: EXIT_PLAN_MODE_V2_TOOL_NAME,
      isReadOnly: false,
      checkPermissions: { behavior: 'ask', message: 'Exit plan mode?' },
    })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).not.toBe('deny')
  })

  test('8. MCP-like tool with isReadOnly=false is denied in plan mode', async () => {
    const tool = fakeTool({
      name: 'mcp__my_server__do_thing',
      isReadOnly: false,
    })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).toBe('deny')
  })

  test('9. MCP-like tool with isReadOnly=true passes the gate', async () => {
    const tool = fakeTool({
      name: 'mcp__my_server__read_thing',
      isReadOnly: true,
    })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).not.toBe('deny')
  })

  test('11. tool with requiresUserInteraction (e.g. PowerShell) is hard-denied, no prompt', async () => {
    const tool = fakeTool({
      name: 'PowerShell',
      isReadOnly: false,
      requiresUserInteraction: true,
    })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).toBe('deny')
    expect(result.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
  })

  test('non-plan modes are unaffected: default mode still asks for non-readonly tool', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await callGate(tool, makeContext({ mode: 'default' }))
    expect(result.behavior).not.toBe('deny')
  })

  test('7. auto mode inside plan mode still hard-denies non-readonly tools', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await callGate(
      tool,
      makeContext({ mode: 'plan', isAutoModeAvailable: true }),
    )
    expect(result.behavior).toBe('deny')
    expect(result.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
  })

  test('10. user always-allow rule (Edit(*)) is overridden by plan mode', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await callGate(
      tool,
      makeContext({
        mode: 'plan',
        alwaysAllowRules: {
          userSettings: ['FileEdit'],
        },
      }),
    )
    expect(result.behavior).toBe('deny')
    expect(result.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
  })

  test('non-plan modes are unaffected: acceptEdits still allows', async () => {
    const tool = fakeTool({
      name: 'FileEdit',
      isReadOnly: false,
      checkPermissions: {
        behavior: 'allow',
        updatedInput: {},
        decisionReason: { type: 'other', reason: 'acceptEdits' },
      },
    })
    const result = await callGate(tool, makeContext({ mode: 'acceptEdits' }))
    expect(result.behavior).toBe('allow')
  })
})

describe('plan mode hard gate — checkRuleBasedPermissions (PreToolUse hook path)', () => {
  test('hook approval path denies non-readonly tool in plan mode', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await checkRuleBasedPermissions(
      tool,
      {},
      makeContext({ mode: 'plan' }),
    )
    expect(result?.behavior).toBe('deny')
    expect(result?.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
  })

  test('hook approval path allows read-only tool in plan mode', async () => {
    const tool = fakeTool({ name: 'Grep', isReadOnly: true })
    const result = await checkRuleBasedPermissions(
      tool,
      {},
      makeContext({ mode: 'plan' }),
    )
    expect(result).toBeNull()
  })

  test('hook approval path allows plan-file write (tool.checkPermissions=allow)', async () => {
    const tool = fakeTool({
      name: 'FileWrite',
      isReadOnly: false,
      checkPermissions: {
        behavior: 'allow',
        updatedInput: {},
        decisionReason: { type: 'other', reason: 'plan file' },
      },
    })
    const result = await checkRuleBasedPermissions(
      tool,
      {},
      makeContext({ mode: 'plan' }),
    )
    expect(result).toBeNull()
  })

  test('hook approval path: inherited bypass lets non-readonly through in plan mode', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await checkRuleBasedPermissions(
      tool,
      {},
      makeContext({
        mode: 'plan',
        isBypassPermissionsModeAvailable: true,
      }),
    )
    expect(result).toBeNull()
  })

  test('hook approval path: non-plan modes unaffected', async () => {
    const tool = fakeTool({ name: 'FileEdit', isReadOnly: false })
    const result = await checkRuleBasedPermissions(
      tool,
      {},
      makeContext({ mode: 'default' }),
    )
    expect(result).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Plan mode → classifier lane for Bash. `feature('TRANSCRIPT_CLASSIFIER')` is
// false under `bun test`, so neither autoModeStateModule nor the classifier
// branch exists here and the gate above cannot be driven end to end. What CAN
// be pinned: the decision table the gate consults, and — as text, the way
// redirect.test.ts pins BashTool's wiring — that the gate consults it and
// that the acceptEdits fast path stands down in plan mode.
// ---------------------------------------------------------------------------

describe('plan mode → classifier lane (planModeDefersToClassifier)', () => {
  test('Bash with auto mode active defers to the classifier', () => {
    expect(planModeDefersToClassifier('Bash', true)).toBe(true)
  })

  test('Bash without auto mode keeps the hard deny', () => {
    expect(planModeDefersToClassifier('Bash', false)).toBe(false)
  })

  test('Write, Edit, Patch and MCP tools keep the hard deny even under auto mode', () => {
    for (const name of ['Write', 'Edit', 'Patch', 'NotebookEdit', 'mcp__srv__tool']) {
      expect(planModeDefersToClassifier(name, true)).toBe(false)
    }
  })

  test('without auto mode the gate still denies a non-readonly Bash in plan mode', async () => {
    // autoModeStateModule is null under bun test, so this IS the "auto mode
    // off" arm of the gate as production runs it.
    const tool = fakeTool({ name: 'Bash', isReadOnly: false })
    const result = await callGate(tool, makeContext({ mode: 'plan' }))
    expect(result.behavior).toBe('deny')
    expect(result.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
  })

  describe('wiring (text)', () => {
    const src = readFileSync(new URL('./permissions.ts', import.meta.url), 'utf8')

    test('the hard gate consults the predicate with the live auto-mode signal', () => {
      expect(src).toContain(
        'planModeDefersToClassifier(\n      tool.name,\n      autoModeStateModule?.isAutoModeActive() ?? false,\n    )',
      )
    })

    test('the acceptEdits fast path stands down in plan mode', () => {
      // Without this, `rm`/`mv`/`sed` would be auto-allowed in plan mode
      // before the classifier ever saw them.
      expect(src).toContain(
        "tool.name !== AGENT_TOOL_NAME &&\n        appState.toolPermissionContext.mode !== 'plan'",
      )
    })
  })
})

describe('auto-mode wiring (text)', () => {
  // The auto-mode branch is feature('TRANSCRIPT_CLASSIFIER'), false under bun
  // test, so the call is pinned on the source; what the helper returns is
  // pinned in yoloClassifier/transcript.test.ts.
  const src = readFileSync(new URL('./permissions.ts', import.meta.url), 'utf8')

  test('the classifier hears the calls the response made before this one', () => {
    expect(src).toContain(
      'context.abortController.signal,\n          earlierCallsOfResponse(context.responseToolUses, toolUseID),\n',
    )
  })

  test('the action names the PreToolUse hook that rewrote the input (census 12-18 rtk denials)', () => {
    // toolExecution.hookRewrite.test.ts pins that the context carries it here.
    expect(src).toContain('formatActionForClassifier(tool.name, input, context.hookInputRewrite)')
  })
})
