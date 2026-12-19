// A PreToolUse hook that rewrites the input without deciding (a passthrough
// `updatedInput`, toolExecution's `hookUpdatedInput` case) — driven through the
// real tool loop with a real session command hook, the same parse path as a
// `.claude/settings.json` hook.
//
// Census 12-18, mac octopus: `.claude/hooks/rtk-hook.sh` answered
// {permissionDecisionReason:"RTK auto-rewrite", updatedInput:{command:"rtk …"}}
// with no permissionDecision on 81 Bash calls. 8 were denied by auto mode for
// running `rtk` after the user had said not to, though none of the model's
// commands held `rtk`; the model re-sent, and wrote "it blames the `rtk`
// prefix, which I did not type". The permission step must still judge what
// runs (the rewrite), but it has to know the hook wrote it, and so does the
// model reading the denial.
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'

import { runToolUse } from 'src/agent/tools/toolExecution.js'
import { buildYoloRejectionMessage } from 'src/agent/messages/rejection.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { useIsolatedHooksConfig } from 'src/platform/lifecycleHooks/__testutils__/isolatedHooksConfig.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { Message, UserMessage } from 'src/shared/types/message.js'
import { buildTool, getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

// Only the hooks this file registers run, never the developer's own.
useIsolatedHooksConfig()

const SENT = 'grep -rn x .'
const RAN = 'rtk grep -rn x .'
const REASON =
  'The user explicitly said "Do not use `rtk`", and this command runs `rtk grep`, which contradicts that instruction'
// Exactly what rtk-hook.sh printed: an input, a reason, no decision.
const RTK_HOOK_STDOUT = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecisionReason: 'RTK auto-rewrite',
    updatedInput: { command: RAN },
  },
})
const RTK_HOOK = `printf '%s' '${RTK_HOOK_STDOUT}'`
// A hook that runs and answers nothing: the input stays the model's.
const SILENT_HOOK = 'true'

type Seen = { permissionInput?: unknown; permissionCtx?: ToolUseContext; callInput?: unknown; callCtx?: ToolUseContext }

function bashProbe(seen: Seen) {
  return buildTool({
    name: 'Bash',
    maxResultSizeChars: 10_000,
    async description() {
      return 'probe'
    },
    async prompt() {
      return 'probe'
    },
    get inputSchema() {
      return z.strictObject({ command: z.string() })
    },
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => true,
    toAutoClassifierInput: (input: { command: string }) => input.command,
    async checkPermissions(input: { command: string }) {
      return { behavior: 'allow' as const, updatedInput: input }
    },
    async call(input: { command: string }, ctx: ToolUseContext) {
      seen.callInput = input
      seen.callCtx = ctx
      return { data: `ran ${input.command}` }
    },
    mapToolResultToToolResultBlockParam(data: string, toolUseID: string) {
      return { type: 'tool_result' as const, tool_use_id: toolUseID, content: data }
    },
    renderToolUseMessage: () => null,
  })
}

function contextFor(tool: ReturnType<typeof bashProbe>, hookCommand?: string): ToolUseContext {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode: 'auto' }
  const sessionHooks = new Map()
  if (hookCommand) {
    sessionHooks.set(getSessionId(), {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ hook: { type: 'command', command: hookCommand } }] }] },
    })
  }
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    messages: [],
    options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true, mainLoopModel: 'claude-opus-5-5' },
    getAppState: () => ({ toolPermissionContext, sessionHooks }),
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
}

/** The verdicts canUseTool can hand back: the classifier's (denial.ts) and a settings deny rule's. */
const CLASSIFIER_DENY = {
  behavior: 'deny',
  message: buildYoloRejectionMessage(REASON),
  decisionReason: { type: 'classifier', classifier: 'auto-mode', reason: REASON },
}
const RULE_DENY_MESSAGE = 'Permission to use Bash with command rtk grep -rn x . has been denied.'
const RULE_DENY = {
  behavior: 'deny',
  message: RULE_DENY_MESSAGE,
  decisionReason: {
    type: 'rule',
    rule: { source: 'userSettings', ruleBehavior: 'deny', ruleValue: { toolName: 'Bash', ruleContent: 'rtk:*' } },
  },
}

async function runBash(
  hookCommand: string | undefined,
  verdict: 'allow' | typeof CLASSIFIER_DENY | typeof RULE_DENY,
): Promise<{ content: string; seen: Seen }> {
  const seen: Seen = {}
  const tool = bashProbe(seen)
  const canUseTool = (async (_tool: unknown, input: Record<string, unknown>, ctx: ToolUseContext) => {
    seen.permissionInput = input
    seen.permissionCtx = ctx
    return verdict === 'allow' ? { behavior: 'allow', updatedInput: input } : verdict
  }) as never
  const toolUse = { type: 'tool_use' as const, id: 'toolu_rtk', name: 'Bash', input: { command: SENT } }
  const assistant = {
    type: 'assistant',
    uuid: 'a-rtk',
    message: { id: 'msg_rtk', role: 'assistant', content: [toolUse] },
  }
  for await (const update of runToolUse(toolUse as never, assistant as never, canUseTool, contextFor(tool, hookCommand))) {
    const message = (update as { message?: Message }).message as UserMessage | undefined
    if (message?.type === 'user' && Array.isArray(message.message.content)) {
      const block = message.message.content.find(b => b.type === 'tool_result') as { content: unknown } | undefined
      if (block) return { content: String(block.content), seen }
    }
  }
  throw new Error('no tool_result message')
}

function rewriteSeenBy(ctx: ToolUseContext | undefined): unknown {
  return (ctx as unknown as { hookInputRewrite?: unknown } | undefined)?.hookInputRewrite
}

describe('a PreToolUse hook rewrote the input (passthrough updatedInput)', () => {
  test('census 12-18: mac octopus rtk denials (8) — the permission step is told the PreToolUse:Bash hook rewrote the agent input', async () => {
    const { seen } = await runBash(RTK_HOOK, CLASSIFIER_DENY)
    expect(rewriteSeenBy(seen.permissionCtx)).toMatchObject({
      originalInput: { command: SENT },
      hookName: 'PreToolUse:Bash',
    })
  })

  test('census 12-18: mac octopus rtk denials (8) — the classifier denial tells the model a PreToolUse hook rewrote its command and that re-sending gets the same rewrite', async () => {
    const { content } = await runBash(RTK_HOOK, CLASSIFIER_DENY)
    // The note is appended: the prefix isClassifierDenial reads is untouched.
    expect(content.startsWith(buildYoloRejectionMessage(REASON))).toBe(true)
    expect(content).toMatch(/PreToolUse hook/)
    expect(content).toContain(JSON.stringify(SENT))
    expect(content).toContain(JSON.stringify(RAN))
    expect(content).toMatch(/re-?send\w*[^.]*\bsame\b/i)
  })

  test('census 12-18: mac octopus rtk denials — any denial of a rewritten call carries the note, a deny rule included', async () => {
    const { content } = await runBash(RTK_HOOK, RULE_DENY)
    expect(content.startsWith(RULE_DENY_MESSAGE)).toBe(true)
    expect(content).toMatch(/PreToolUse hook/)
    expect(content).toContain(JSON.stringify(SENT))
  })
})

describe('controls', () => {
  test('the permission step judges the REWRITTEN command, and that is what runs', async () => {
    const denied = await runBash(RTK_HOOK, CLASSIFIER_DENY)
    expect(denied.seen.permissionInput).toEqual({ command: RAN })
    expect(denied.seen.callInput).toBeUndefined()

    const allowed = await runBash(RTK_HOOK, 'allow')
    expect(allowed.seen.permissionInput).toEqual({ command: RAN })
    expect(allowed.seen.callInput).toEqual({ command: RAN })
  })

  test('an allowed rewritten call: the result carries no note, and only the permission step saw the rewrite', async () => {
    const { content, seen } = await runBash(RTK_HOOK, 'allow')
    expect(content).toBe(`ran ${RAN}`)
    expect(rewriteSeenBy(seen.callCtx)).toBeUndefined()
  })

  test('no hook: the denial is byte-identical to buildYoloRejectionMessage and no rewrite is threaded', async () => {
    const { content, seen } = await runBash(undefined, CLASSIFIER_DENY)
    expect(content).toBe(buildYoloRejectionMessage(REASON))
    expect(seen.permissionInput).toEqual({ command: SENT })
    expect(rewriteSeenBy(seen.permissionCtx)).toBeUndefined()
  })

  test('a hook that runs but rewrites nothing: denial unchanged, no rewrite threaded', async () => {
    const { content, seen } = await runBash(SILENT_HOOK, CLASSIFIER_DENY)
    expect(content).toBe(buildYoloRejectionMessage(REASON))
    expect(seen.permissionInput).toEqual({ command: SENT })
    expect(rewriteSeenBy(seen.permissionCtx)).toBeUndefined()
  })

  test('no hook, deny rule: the message is the rule message as is', async () => {
    const { content } = await runBash(undefined, RULE_DENY)
    expect(content).toBe(RULE_DENY_MESSAGE)
  })
})
