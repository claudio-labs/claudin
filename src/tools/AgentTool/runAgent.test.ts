/**
 * Characterization of runAgent, driven for real through the loop harness's
 * scripted model (`__testutils__/runAgentHarness.ts`). What a run sets up,
 * what reaches the model, what lands on disk and what the finally block
 * releases. A resume's own behavior is resumeAgent.cover.test.ts's.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// AgentTool first: agentToolUtils <-> AgentTool form an init cycle (see
// agentToolUtils.test.ts).
import 'src/tools/AgentTool/AgentTool.js'
import { filterIncompleteToolCalls } from 'src/tools/AgentTool/runAgent.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import { EXPLORE_AGENT } from 'src/tools/AgentTool/built-in/exploreAgent.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import {
  driveAgent,
  makeParentContext,
  MODEL,
  PROBE,
  PROBE_RESULT,
  plainProbe,
  readSidechain,
  useRunAgentHarness,
  type ModelStep,
} from 'src/tools/AgentTool/__testutils__/runAgentHarness.js'
import { stubTool } from 'src/agent/cache/__testutils__/loopHarness.js'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import * as agentContext from 'src/agent/context.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { getAgentPlanSlug, serializeDossier } from 'src/agent/planDossier.js'
import { DEFAULT_AGENT_PROMPT } from 'src/agent/prompts/prompts.js'
import { asSystemPrompt } from 'src/agent/systemPromptType.js'
import * as commands from 'src/commands/commands.js'
import * as mcpClient from 'src/mcp/client.js'
import * as mcpConfig from 'src/mcp/config.js'
import * as hooks from 'src/platform/lifecycleHooks/hooks.js'
import { getAgentTranscriptPath, readAgentMetadata } from 'src/sessions/sessionStorage.js'
import { setProjectRoot } from 'src/platform/bootstrap/state.js'
import { isLoggableMessage } from 'src/sessions/pure/logging.js'
import { createAgentId } from 'src/shared/data/uuid.js'
import { AbortError } from 'src/shared/errors.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { Message, UserMessage } from 'src/shared/types/message.js'
import type { Command } from 'src/shared/types/command.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import type { Tools } from 'src/tools/Tool.js'

const harness = useRunAgentHarness()

const spies: Array<{ mockRestore: () => void }> = []
function track<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy)
  return spy
}

const SAVED_SLIM = process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT
const SAVED_THINKING = process.env.CLAUDIN_DISABLE_SUBAGENT_THINKING

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  if (SAVED_SLIM === undefined) delete process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT
  else process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT = SAVED_SLIM
  if (SAVED_THINKING === undefined) delete process.env.CLAUDIN_DISABLE_SUBAGENT_THINKING
  else process.env.CLAUDIN_DISABLE_SUBAGENT_THINKING = SAVED_THINKING
})

const ONE_TOOL_ROUND: ModelStep[] = [{ tools: [{ name: PROBE, input: {} }] }, { text: 'first done' }]
const JUST_TEXT: ModelStep[] = [{ text: 'done' }]

function agent(overrides: Partial<AgentDefinition>): AgentDefinition {
  return { ...GENERAL_PURPOSE_AGENT, ...overrides } as AgentDefinition
}

function wireOf(run: { requests: Array<{ wire: string[] }> }, index = 0): string {
  return run.requests[index]!.wire.join('\n')
}

function attachmentsOf(messages: readonly Message[]) {
  return messages.flatMap(m => (m.type === 'attachment' ? [m.attachment as Record<string, unknown>] : []))
}

async function waitForMetadata(agentId: AgentId) {
  for (let i = 0; i < 50; i++) {
    const meta = await readAgentMetadata(agentId)
    if (meta) return meta
    await new Promise(r => setTimeout(r, 10))
  }
  return null
}

// ---------------------------------------------------------------------------
// filterIncompleteToolCalls
// ---------------------------------------------------------------------------

function assistantWithToolUse(id: string): Message {
  return createAssistantMessage({
    content: [{ type: 'tool_use', id, name: PROBE, input: {} }] as never,
  })
}

function toolResult(id: string): Message {
  return createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] as never,
  })
}

describe('filterIncompleteToolCalls', () => {
  test('drops an assistant whose tool_use has no result, keeps the answered one', () => {
    const answered = assistantWithToolUse('toolu_a')
    const result = toolResult('toolu_a')
    const orphan = assistantWithToolUse('toolu_b')
    const prompt = createUserMessage({ content: 'hi' })
    expect(filterIncompleteToolCalls([prompt, answered, result, orphan])).toEqual([prompt, answered, result])
  })

  test('keeps text-only assistants, string-content users and anything else', () => {
    const text = createAssistantMessage({ content: 'plain answer' })
    const user = createUserMessage({ content: 'a string prompt' })
    const att = createAttachmentMessage({
      type: 'hook_additional_context',
      content: ['x'],
      hookName: 'h',
      toolUseID: 't',
      hookEvent: 'SubagentStart',
    })
    expect(filterIncompleteToolCalls([user, text, att])).toEqual([user, text, att])
  })

  test('one unanswered call drops the whole assistant even when a sibling call was answered', () => {
    const both = createAssistantMessage({
      content: [
        { type: 'tool_use', id: 'toolu_1', name: PROBE, input: {} },
        { type: 'tool_use', id: 'toolu_2', name: PROBE, input: {} },
      ] as never,
    })
    const result = toolResult('toolu_1')
    expect(filterIncompleteToolCalls([both, result])).toEqual([result])
  })
})

// ---------------------------------------------------------------------------
// A fresh background run
// ---------------------------------------------------------------------------

describe('a fresh background run', () => {
  test('runs the tool round and yields what the loop produced', async () => {
    const run = await driveAgent({ script: ONE_TOOL_ROUND, tools: [plainProbe()] })
    expect(run.unusedSteps).toBe(0)
    expect(run.requests.length).toBe(2)
    expect(wireOf(run)).toContain('first task')
    expect(wireOf(run, 1)).toContain('probe result line')
    const types = run.yielded.map(m => m.type)
    expect(types).toContain('assistant')
    expect(types).toContain('user')
    expect(run.calls[0]!.agentId).toBe(run.agentId)
  })

  test('records the prompt and each loop message to the sidechain, chained by parentUuid', async () => {
    const run = await driveAgent({ script: ONE_TOOL_ROUND, tools: [plainProbe()] })
    // Attachments the loop yields are kept too (attachmentPersistence.ts): a
    // claude_md_delta appears here when an earlier file moved the user context.
    const entries = (await readSidechain(run.agentId)).filter(
      e => e.type === 'user' || e.type === 'assistant' || e.type === 'attachment',
    )
    // prompt + (thinking, tool_use) + tool_result + (thinking, text)
    expect(entries.filter(e => e.type !== 'attachment').length).toBe(6)
    expect(entries[0]!.parentUuid ?? null).toBeNull()
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.parentUuid).toBe(entries[i - 1]!.uuid)
    }
    expect(entries.every(e => e.isSidechain === true && e.agentId === run.agentId)).toBe(true)
    const yieldedUuids = run.yielded.filter(isLoggableMessage).map(m => m.uuid)
    expect(entries.slice(1).map(e => e.uuid)).toEqual(yieldedUuids)
  })

  test('a progress message is recorded but does not become the next parent', async () => {
    const tool = stubTool({ name: PROBE, result: PROBE_RESULT, progress: [{ type: 'probe_progress', n: 1 }] })
    const run = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    const at = run.yielded.findIndex(m => m.type === 'progress')
    expect(at).toBeGreaterThan(0)
    const [before, progress, after] = run.yielded.slice(at - 1, at + 2)
    expect(after!.type).toBe('user')
    // The session log keeps no progress; the tool_result hangs off the tool_use.
    // That holds even without runAgent's `type !== 'progress'` guard: a
    // tool_result takes its parent from sourceToolAssistantUUID (project.ts),
    // and the loop yields nothing else right after a progress message, so no
    // probe of that guard can go red here.
    const entries = await readSidechain(run.agentId)
    const resultEntry = entries.find(e => e.uuid === after!.uuid)!
    expect(resultEntry.parentUuid).toBe(before!.uuid)
    expect(resultEntry.parentUuid).not.toBe(progress!.uuid)
  })

  test('writes the agent metadata a resume reads', async () => {
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: {
        worktreePath: '/tmp/some-worktree',
        description: 'look around',
        readOnly: true,
        effort: 'low',
        toolFilter: 'sync',
      },
    })
    expect(await waitForMetadata(run.agentId)).toEqual({
      agentType: 'Code',
      worktreePath: '/tmp/some-worktree',
      description: 'look around',
      readOnly: true,
      effort: 'low',
      toolFilter: 'sync',
    })
  })

  test('metadata leaves out what the spawn did not set; the filter follows isAsync', async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(await waitForMetadata(run.agentId)).toEqual({ agentType: 'Code', toolFilter: 'async' })
    const sync = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], params: { isAsync: false } })
    expect(await waitForMetadata(sync.agentId)).toEqual({ agentType: 'Code', toolFilter: 'sync' })
  })

  test('a transcript subdir routes the sidechain there for the run and is released after', async () => {
    const agentId = createAgentId()
    const pathsDuringRun: string[] = []
    await driveAgent({
      agentId,
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: { transcriptSubdir: 'workflows/run-1' },
      beforeRequest: () => {
        pathsDuringRun.push(getAgentTranscriptPath(agentId))
      },
    })
    expect(pathsDuringRun[0]).toContain('/subagents/workflows/run-1/')
    expect(existsSync(pathsDuringRun[0]!)).toBe(true)
    expect(getAgentTranscriptPath(agentId)).not.toContain('workflows/run-1')
  })

  test('onQueryProgress fires for every message the loop yields', async () => {
    let ticks = 0
    const run = await driveAgent({
      script: ONE_TOOL_ROUND,
      tools: [plainProbe()],
      params: { onQueryProgress: () => ticks++ },
    })
    expect(ticks).toBeGreaterThanOrEqual(run.yielded.length)
  })

  test("a message_start with a TTFT goes to the parent's metrics and is not yielded", async () => {
    const ttfts: number[] = []
    const parent = makeParentContext([plainProbe()] as Tools, {
      overrides: { pushApiMetricsEntry: (ms: number) => ttfts.push(ms) } as never,
    })
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      parent,
      beforeRequest: () => [
        { type: 'stream_event', event: { type: 'message_start', message: {} }, ttftMs: 42 },
        { type: 'stream_event', event: { type: 'message_start', message: {} } },
      ],
    })
    expect(ttfts).toEqual([42])
    expect(run.yielded.some(m => (m.type as string) === 'stream_event')).toBe(false)
  })

  test('an attachment the loop yields reaches the caller', async () => {
    const tool = stubTool({
      name: PROBE,
      result: PROBE_RESULT,
      newMessages: () => [
        createAttachmentMessage({
          type: 'hook_additional_context',
          content: ['MID-LOOP ATTACHMENT'],
          hookName: 'PostToolUse:probe',
          toolUseID: 'toolu_probe_hook',
          hookEvent: 'PostToolUse',
        }),
      ],
    })
    const run = await driveAgent({ script: ONE_TOOL_ROUND, tools: [tool] })
    expect(attachmentsOf(run.yielded).some(a => a.hookName === 'PostToolUse:probe')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Max turns, the definition's callback, abort
// ---------------------------------------------------------------------------

describe('how a run ends', () => {
  test('max turns stops the loop quietly: no error, no max_turns_reached yielded', async () => {
    const run = await driveAgent({
      script: [{ tools: [{ name: PROBE, input: {} }] }, { tools: [{ name: PROBE, input: {} }] }, { text: 'x' }],
      tools: [plainProbe()],
      params: { maxTurns: 1 },
    })
    expect(run.requests.length).toBe(1)
    expect(attachmentsOf(run.yielded).some(a => a.type === 'max_turns_reached')).toBe(false)
  })

  test("the definition's maxTurns applies when the call sets none", async () => {
    const run = await driveAgent({
      script: [{ tools: [{ name: PROBE, input: {} }] }, { tools: [{ name: PROBE, input: {} }] }, { text: 'x' }],
      tools: [plainProbe()],
      agentDefinition: agent({ maxTurns: 1 }),
    })
    expect(run.requests.length).toBe(1)
  })

  test("a built-in definition's callback runs once a run completes", async () => {
    let called = 0
    await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ callback: () => called++ } as never),
    })
    expect(called).toBe(1)
  })

  test('a custom definition never has its callback run', async () => {
    let called = 0
    await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ source: 'userSettings', callback: () => called++ } as never),
    })
    expect(called).toBe(0)
  })

  test('an abort mid-run throws AbortError, skips the callback and still cleans up', async () => {
    const controller = new AbortController()
    const agentId = createAgentId()
    let called = 0
    let slugDuringRun: string | undefined
    const appState = getDefaultAppState()
    const parent = makeParentContext([plainProbe()] as Tools, {
      appState: { ...appState, todos: { ...appState.todos, [agentId]: [] } } as never,
    })
    const run = await driveAgent({
      agentId,
      parent,
      script: JUST_TEXT,
      tools: [plainProbe()],
      inheritedPlanSlug: 'some-plan',
      agentDefinition: agent({ callback: () => called++ } as never),
      params: { override: { abortController: controller } },
      captureError: true,
      beforeRequest: () => {
        slugDuringRun = getAgentPlanSlug(agentId)
        controller.abort()
      },
    })
    expect(run.error).toBeInstanceOf(AbortError)
    expect(called).toBe(0)
    expect(slugDuringRun).toBe('some-plan')
    expect(getAgentPlanSlug(agentId)).toBeUndefined()
    expect(agentId in parent.store.get().todos).toBe(false)
  })

  test("a sync run shares its parent's abort controller; an async one gets its own", async () => {
    const parentSync = makeParentContext([plainProbe()] as Tools)
    const sync = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], parent: parentSync, params: { isAsync: false } })
    expect(sync.cacheSafe!.context.abortController).toBe(parentSync.abortController)
    const parentAsync = makeParentContext([plainProbe()] as Tools)
    const async_ = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], parent: parentAsync })
    expect(async_.cacheSafe!.context.abortController).not.toBe(parentAsync.abortController)
  })
})

// ---------------------------------------------------------------------------
// The finally block
// ---------------------------------------------------------------------------

describe('cleanup after a run', () => {
  test("drops this agent's todos entry and keeps everyone else's", async () => {
    const agentId = createAgentId()
    const appState = getDefaultAppState()
    const parent = makeParentContext([plainProbe()] as Tools, {
      appState: { ...appState, todos: { other: [], [agentId]: [] } } as never,
    })
    await driveAgent({ agentId, parent, script: JUST_TEXT, tools: [plainProbe()] })
    expect(Object.keys(parent.store.get().todos)).toEqual(['other'])
  })

  test('leaves the state object alone when the agent had no todos', async () => {
    const parent = makeParentContext([plainProbe()] as Tools)
    const before = parent.store.get()
    await driveAgent({ parent, script: JUST_TEXT, tools: [plainProbe()] })
    expect(parent.store.get()).toBe(before)
  })

  test("releases the agent's file state and its initial messages", async () => {
    let held: Message[] | undefined
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: {
        readFileState: (() => {
          const cache = createFileStateCacheWithSizeLimit(10)
          cache.set('/tmp/a.ts', { content: 'x', timestamp: 1, offset: undefined, limit: undefined })
          return cache
        })(),
        onCacheSafeParams: p => {
          held = p.forkContextMessages
        },
      },
    })
    expect(held).toEqual([])
    expect(run.requests.length).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Model, tools and options
// ---------------------------------------------------------------------------

describe('the model, tools and options a run gets', () => {
  test("an inherit definition runs on the parent's model", async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ model: 'inherit' }) })
    expect(run.calls[0]!.model).toBe(MODEL)
    expect(run.cacheSafe!.context.options.mainLoopModel).toBe(MODEL)
  })

  test('an async run is non-interactive and drops tools outside the background allowlist', async () => {
    const local = stubTool({ name: 'LocalOnlyTool', result: 'x' })
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe(), local] })
    expect(run.cacheSafe!.context.options.isNonInteractiveSession).toBe(true)
    expect(run.calls[0]!.toolNames).toEqual([PROBE])
  })

  test("a sync run keeps such a tool and the parent's interactivity", async () => {
    const local = stubTool({ name: 'LocalOnlyTool', result: 'x' })
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe(), local], params: { isAsync: false } })
    expect(run.cacheSafe!.context.options.isNonInteractiveSession).toBe(false)
    expect(run.calls[0]!.toolNames).toEqual([PROBE, 'LocalOnlyTool'])
  })

  test('an async run with the sync filter keeps that tool too', async () => {
    const local = stubTool({ name: 'LocalOnlyTool', result: 'x' })
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe(), local], params: { toolFilter: 'sync' } })
    expect(run.calls[0]!.toolNames).toEqual([PROBE, 'LocalOnlyTool'])
  })

  test("exact tools: the pool as given, the parent's interactivity and thinking, querySource on the options", async () => {
    process.env.CLAUDIN_DISABLE_SUBAGENT_THINKING = '1'
    const local = stubTool({ name: 'LocalOnlyTool', result: 'x' })
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe(), local],
      params: { useExactTools: true, querySource: 'agent:builtin:fork' },
    })
    expect(run.calls[0]!.toolNames).toEqual([PROBE, 'LocalOnlyTool'])
    expect(run.cacheSafe!.context.options.isNonInteractiveSession).toBe(false)
    expect(run.calls[0]!.thinkingConfig).toEqual({ type: 'adaptive' })
    expect(run.cacheSafe!.context.options.querySource).toBe('agent:builtin:fork')
  })

  test('without exact tools a sub-agent follows subagentThinkingConfig and carries no querySource option', async () => {
    process.env.CLAUDIN_DISABLE_SUBAGENT_THINKING = '1'
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(run.calls[0]!.thinkingConfig).toEqual({ type: 'disabled' })
    expect(run.cacheSafe!.context.options.querySource).toBeUndefined()
  })

  test('an Agent(types) spec scopes the agent types the child may spawn', async () => {
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ tools: [PROBE, 'Agent(Explore, Plan)'] }),
    })
    expect(run.calls[0]!.allowedAgentTypes).toEqual(['Explore', 'Plan'])
    expect(run.calls[0]!.toolNames).toEqual([PROBE])
  })

  test("without one the child inherits the parent's scope", async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(run.calls[0]!.allowedAgentTypes).toBeUndefined()
    expect(run.cacheSafe!.context.options.agentDefinitions.activeAgents).toEqual([GENERAL_PURPOSE_AGENT])
  })

  test('preserveToolUseResults and isTeammateOwnLoop reach the child context', async () => {
    const on = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: { preserveToolUseResults: true, isTeammateOwnLoop: true },
    })
    expect(on.cacheSafe!.context.preserveToolUseResults).toBe(true)
    expect(on.cacheSafe!.context.isTeammateOwnLoop).toBe(true)
    const off = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(off.cacheSafe!.context.preserveToolUseResults).toBeFalsy()
    expect(off.cacheSafe!.context.isTeammateOwnLoop).toBeFalsy()
  })
})

// ---------------------------------------------------------------------------
// The system prompt
// ---------------------------------------------------------------------------

describe('the system prompt', () => {
  test("is the definition's prompt, enhanced with the environment", async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    const prompt = run.calls[0]!.systemPrompt.join('\n')
    expect(prompt).toContain(GENERAL_PURPOSE_AGENT.getSystemPrompt({} as never))
    expect(run.cacheSafe!.systemPrompt.length).toBeGreaterThan(1)
  })

  test('falls back to the default agent prompt when the definition throws', async () => {
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({
        getSystemPrompt: () => {
          throw new Error('broken prompt')
        },
      }),
    })
    expect(run.cacheSafe!.systemPrompt[0]).toBe(DEFAULT_AGENT_PROMPT)
    expect(run.cacheSafe!.systemPrompt.length).toBeGreaterThan(1)
  })

  test('an override is sent as given', async () => {
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: { override: { systemPrompt: asSystemPrompt(['PARENT PROMPT VERBATIM']) } },
    })
    expect(run.cacheSafe!.systemPrompt).toEqual(['PARENT PROMPT VERBATIM'])
    expect(run.calls[0]!.systemPrompt[0]).toBe('PARENT PROMPT VERBATIM')
  })
})

// ---------------------------------------------------------------------------
// The context omissions
// ---------------------------------------------------------------------------

describe('user and system context', () => {
  function liveContext() {
    track(
      spyOn(agentContext, 'getUserContext').mockResolvedValue({ claudeMd: 'CLAUDE.MD BODY', currentDate: 'today' } as never),
    )
    track(
      spyOn(agentContext, 'getSystemContext').mockResolvedValue({ gitStatus: 'GIT STATUS', other: 'kept' } as never),
    )
  }
  const live = { override: { userContext: undefined, systemContext: undefined } }

  test('an omitClaudeMd definition drops claudeMd and tells the pipeline to', async () => {
    liveContext()
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ omitClaudeMd: true }), params: live })
    expect(run.cacheSafe!.userContext).toEqual({ currentDate: 'today' })
    expect(run.cacheSafe!.context.omitClaudeMdAttachments).toBe(true)
    // Moot when the whole family goes.
    expect(run.cacheSafe!.context.omitMemoryIndexAttachments).toBe(false)
  })

  test("an explicit userContext override is kept whole, and neither flag is set", async () => {
    liveContext()
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ omitClaudeMd: true }),
      params: { override: { userContext: { claudeMd: 'OVERRIDE' }, systemContext: undefined } },
    })
    expect(run.cacheSafe!.userContext).toEqual({ claudeMd: 'OVERRIDE' })
    expect(run.cacheSafe!.context.omitClaudeMdAttachments).toBe(false)
    expect(run.cacheSafe!.context.omitMemoryIndexAttachments).toBe(false)
  })

  test('the Code agent keeps claudeMd, omits the memory indexes and the git status', async () => {
    liveContext()
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], params: live })
    expect(run.cacheSafe!.userContext).toEqual({ claudeMd: 'CLAUDE.MD BODY', currentDate: 'today' })
    expect(run.cacheSafe!.systemContext).toEqual({ other: 'kept' })
    expect(run.cacheSafe!.context.omitMemoryIndexAttachments).toBe(true)
    expect(run.cacheSafe!.context.omitGitStatusAttachments).toBe(true)
    expect(run.calls[0]!.systemPrompt.join('\n')).not.toContain('GIT STATUS')
  })

  test('CLAUDIN_DISABLE_SLIM_CODE_AGENT gives the Code agent both back', async () => {
    liveContext()
    process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT = '1'
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], params: live })
    expect(run.cacheSafe!.systemContext).toEqual({ gitStatus: 'GIT STATUS', other: 'kept' })
    expect(run.cacheSafe!.context.omitMemoryIndexAttachments).toBe(false)
    expect(run.cacheSafe!.context.omitGitStatusAttachments).toBe(false)
  })

  test('the kill-switch does not reach an omitGitStatus agent without omitMemoryIndexes', async () => {
    liveContext()
    process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT = '1'
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ omitMemoryIndexes: undefined, omitGitStatus: true }),
      params: live,
    })
    expect(run.cacheSafe!.systemContext).toEqual({ other: 'kept' })
  })

  test('omitGitInstructions reaches the pipeline', async () => {
    const on = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ omitGitInstructions: true }) })
    expect(on.cacheSafe!.context.omitGitInstructionsAttachments).toBe(true)
    const off = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(off.cacheSafe!.context.omitGitInstructionsAttachments).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The child's AppState view: permission mode, prompts, rules, effort
// ---------------------------------------------------------------------------

describe("the child's AppState", () => {
  function parentIn(mode: string, extra: Record<string, unknown> = {}) {
    const base = getDefaultAppState()
    return makeParentContext([plainProbe()] as Tools, {
      appState: {
        ...base,
        ...extra,
        toolPermissionContext: { ...base.toolPermissionContext, mode },
      } as never,
    })
  }

  test('an async agent avoids permission prompts and does not wait for automated checks', async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    const ctx = run.cacheSafe!.appState.toolPermissionContext
    expect(ctx.shouldAvoidPermissionPrompts).toBe(true)
    expect(ctx.awaitAutomatedChecksBeforeDialog).toBeUndefined()
  })

  test('an async agent that can show prompts waits for the automated checks instead', async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], params: { canShowPermissionPrompts: true } })
    const ctx = run.cacheSafe!.appState.toolPermissionContext
    expect(ctx.shouldAvoidPermissionPrompts).toBeUndefined()
    expect(ctx.awaitAutomatedChecksBeforeDialog).toBe(true)
  })

  test('a bubble-mode async agent shows prompts, after the automated checks', async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ permissionMode: 'bubble' as never }) })
    const ctx = run.cacheSafe!.appState.toolPermissionContext
    expect(ctx.mode).toBe('bubble')
    expect(ctx.shouldAvoidPermissionPrompts).toBeUndefined()
    expect(ctx.awaitAutomatedChecksBeforeDialog).toBe(true)
  })

  test("a sync agent with nothing to change sees the parent's state object itself", async () => {
    const parent = makeParentContext([plainProbe()] as Tools)
    const run = await driveAgent({ parent, script: JUST_TEXT, tools: [plainProbe()], params: { isAsync: false } })
    expect(run.cacheSafe!.appState).toBe(parent.store.get())
  })

  test("a sync agent that cannot show prompts avoids them", async () => {
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: { isAsync: false, canShowPermissionPrompts: false },
    })
    expect(run.cacheSafe!.appState.toolPermissionContext.shouldAvoidPermissionPrompts).toBe(true)
    expect(run.cacheSafe!.appState.toolPermissionContext.awaitAutomatedChecksBeforeDialog).toBeUndefined()
  })

  test("a definition's permission mode applies under a default parent, and the child gets the plan brief", async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ permissionMode: 'plan' }) })
    expect(run.cacheSafe!.appState.toolPermissionContext.mode).toBe('plan')
    const plan = attachmentsOf(run.cacheSafe!.initialMessages).filter(a => a.type === 'plan_mode')
    expect(plan.length).toBe(1)
    expect(plan[0]!.isSubAgent).toBe(true)
  })

  test('a bypassPermissions parent wins over the definition, and no plan brief is sent', async () => {
    const run = await driveAgent({
      parent: parentIn('bypassPermissions'),
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ permissionMode: 'plan' }),
    })
    expect(run.cacheSafe!.appState.toolPermissionContext.mode).toBe('bypassPermissions')
    expect(attachmentsOf(run.cacheSafe!.initialMessages).some(a => a.type === 'plan_mode')).toBe(false)
  })

  test('a plan-mode parent sends the brief to a child with no mode of its own', async () => {
    const run = await driveAgent({ parent: parentIn('plan'), script: JUST_TEXT, tools: [plainProbe()] })
    expect(attachmentsOf(run.cacheSafe!.initialMessages).some(a => a.type === 'plan_mode')).toBe(true)
    expect(wireOf(run)).toContain('plan mode')
  })

  test('allowedTools replaces the session rules and keeps the cliArg ones', async () => {
    const base = getDefaultAppState()
    const parent = makeParentContext([plainProbe()] as Tools, {
      appState: {
        ...base,
        toolPermissionContext: {
          ...base.toolPermissionContext,
          alwaysAllowRules: { cliArg: ['Bash(ls)'], session: ['Bash(rm -rf)'], userSettings: ['Read'] },
        },
      } as never,
    })
    const run = await driveAgent({ parent, script: JUST_TEXT, tools: [plainProbe()], params: { allowedTools: ['Read(src/**)'] } })
    expect(run.cacheSafe!.appState.toolPermissionContext.alwaysAllowRules).toEqual({
      cliArg: ['Bash(ls)'],
      session: ['Read(src/**)'],
    })
  })

  test("a definition's effort is the child's effort", async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ effort: 'low' }) })
    expect(run.cacheSafe!.appState.effortValue).toBe('low')
  })

  // The session in a worktree, and the agent in another beside it: every Read
  // the agent made in its own directory was denied, or asked about.
  test('an isolated agent may work in its worktree when the session directory does not hold it', async () => {
    const parent = makeParentContext([plainProbe()] as Tools)
    const isolatedIn = async (worktreePath: string) =>
      (await driveAgent({ parent, script: JUST_TEXT, tools: [plainProbe()], params: { isAsync: false, worktreePath } })).cacheSafe!.appState

    const beside = join(dirname(harness.projectDir()), 'agent-a1234567')
    const { additionalWorkingDirectories } = (await isolatedIn(beside)).toolPermissionContext
    expect([...additionalWorkingDirectories]).toEqual([[beside, { path: beside, source: 'session' }]])
    expect(parent.store.get().toolPermissionContext.additionalWorkingDirectories.size).toBe(0)

    // Under the session's directory it may already.
    expect(await isolatedIn(join(harness.projectDir(), '.claudin', 'worktrees', 'agent-a1234567'))).toBe(parent.store.get())
  })
})

// ---------------------------------------------------------------------------
// Read file state
// ---------------------------------------------------------------------------

describe('the read file state', () => {
  function parentHolding(path: string) {
    const parent = makeParentContext([plainProbe()] as Tools)
    parent.readFileState.set(path, { content: 'x', timestamp: 1, offset: undefined, limit: undefined })
    return parent
  }

  test('a fresh agent starts empty', async () => {
    const run = await driveAgent({ parent: parentHolding('/tmp/parent.ts'), script: JUST_TEXT, tools: [plainProbe()] })
    expect(run.cacheSafe!.readFileStateKeys).toEqual([])
  })

  test("a fork clones the parent's, and the parent keeps its own after the run", async () => {
    const parent = parentHolding('/tmp/parent.ts')
    const run = await driveAgent({ parent, script: JUST_TEXT, tools: [plainProbe()], params: { forkContextMessages: [] } })
    expect(run.cacheSafe!.readFileStateKeys).toEqual(['/tmp/parent.ts'])
    expect(run.cacheSafe!.context.readFileState).not.toBe(parent.readFileState)
    expect([...parent.readFileState.keys()]).toEqual(['/tmp/parent.ts'])
  })

  test('a state handed in (a resume) wins over both', async () => {
    const given = createFileStateCacheWithSizeLimit(10)
    given.set('/tmp/resumed.ts', { content: 'y', timestamp: 2, offset: undefined, limit: undefined })
    const run = await driveAgent({
      parent: parentHolding('/tmp/parent.ts'),
      script: JUST_TEXT,
      tools: [plainProbe()],
      params: { forkContextMessages: [], readFileState: given },
    })
    expect(run.cacheSafe!.readFileStateKeys).toEqual(['/tmp/resumed.ts'])
  })
})

// ---------------------------------------------------------------------------
// Fork context messages and the plan dossier
// ---------------------------------------------------------------------------

async function writeDossier(slug: string): Promise<void> {
  await serializeDossier({
    version: 1,
    planSlug: slug,
    planContent: 'Step 1: change the probe. Step 2: verify.',
    filesToEdit: [],
    capturedAt: new Date().toISOString(),
    entries: [],
  })
}

function dossiersIn(messages: readonly Message[]) {
  return attachmentsOf(messages).filter(a => a.hookName === 'PlanDossier')
}

describe('fork context and the plan dossier', () => {
  test("a fork's context goes first, without the parent's unanswered tool call", async () => {
    const context = [
      createUserMessage({ content: 'PARENT PROMPT' }),
      assistantWithToolUse('toolu_parent_1'),
      toolResult('toolu_parent_1'),
      assistantWithToolUse('toolu_parent_dangling'),
    ]
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], params: { forkContextMessages: context } })
    const initial = run.cacheSafe!.initialMessages
    expect(initial.slice(0, 3)).toEqual(context.slice(0, 3))
    expect(initial.includes(context[3]!)).toBe(false)
    expect(wireOf(run).indexOf('PARENT PROMPT')).toBeLessThan(wireOf(run).indexOf('first task'))
    expect(wireOf(run)).not.toContain('toolu_parent_dangling')
  })

  test('a fresh run with an inherited plan slug gets one dossier, and holds the slug only while it runs', async () => {
    const slug = `cover-plan-${Date.now()}`
    await writeDossier(slug)
    const agentId = createAgentId()
    let during: string | undefined
    const run = await driveAgent({
      agentId,
      script: JUST_TEXT,
      tools: [plainProbe()],
      inheritedPlanSlug: slug,
      beforeRequest: () => {
        during = getAgentPlanSlug(agentId)
      },
    })
    expect(dossiersIn(run.cacheSafe!.initialMessages).length).toBe(1)
    expect(wireOf(run)).toContain('<plan-dossier>')
    expect(during).toBe(slug)
    expect(getAgentPlanSlug(agentId)).toBeUndefined()
  })

  test('a fork gets no dossier: its context already carries the plan', async () => {
    const slug = `cover-plan-fork-${Date.now()}`
    await writeDossier(slug)
    const agentId = createAgentId()
    let during: string | undefined
    const run = await driveAgent({
      agentId,
      script: JUST_TEXT,
      tools: [plainProbe()],
      inheritedPlanSlug: slug,
      params: { forkContextMessages: [] },
      beforeRequest: () => {
        during = getAgentPlanSlug(agentId)
      },
    })
    expect(dossiersIn(run.cacheSafe!.initialMessages)).toEqual([])
    expect(during).toBe(slug)
  })

  test('an Explore agent gets no dossier', async () => {
    const slug = `cover-plan-explore-${Date.now()}`
    await writeDossier(slug)
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: EXPLORE_AGENT,
      inheritedPlanSlug: slug,
    })
    expect(dossiersIn(run.cacheSafe!.initialMessages)).toEqual([])
  })

  test('a slug with no dossier on disk injects nothing', async () => {
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], inheritedPlanSlug: 'no-such-plan' })
    expect(dossiersIn(run.cacheSafe!.initialMessages)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

describe('hooks', () => {
  test("SubagentStart hooks' additional context opens the run as one attachment", async () => {
    const seen: unknown[][] = []
    track(
      spyOn(hooks, 'executeSubagentStartHooks').mockImplementation((async function* (...args: unknown[]) {
        seen.push(args)
        yield { additionalContexts: ['FROM HOOK ONE'] }
        yield { additionalContexts: [] }
        yield {}
        yield { additionalContexts: ['FROM HOOK TWO'] }
      }) as never),
    )
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(seen.length).toBe(1)
    expect(seen[0]!.slice(0, 2)).toEqual([run.agentId, 'Code'])
    expect(seen[0]![2]).toBeInstanceOf(AbortSignal)
    const fromHooks = attachmentsOf(run.cacheSafe!.initialMessages).filter(a => a.hookName === 'SubagentStart')
    expect(fromHooks.length).toBe(1)
    expect(fromHooks[0]!.content).toEqual(['FROM HOOK ONE', 'FROM HOOK TWO'])
    expect(wireOf(run)).toContain('FROM HOOK TWO')
  })

  test('no additional context, no attachment', async () => {
    track(
      spyOn(hooks, 'executeSubagentStartHooks').mockImplementation((async function* () {
        yield { additionalContexts: [] }
      }) as never),
    )
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(attachmentsOf(run.cacheSafe!.initialMessages).some(a => a.hookName === 'SubagentStart')).toBe(false)
  })

  test("a definition's frontmatter hooks live under the agent's id for the run only", async () => {
    const agentId = createAgentId()
    const parent = makeParentContext([plainProbe()] as Tools)
    let during: unknown
    await driveAgent({
      agentId,
      parent,
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({
        hooks: { PreToolUse: [{ matcher: 'NoSuchTool', hooks: [{ type: 'command', command: 'true' }] }] } as never,
      }),
      beforeRequest: () => {
        during = parent.store.get().sessionHooks.get(agentId)
      },
    })
    expect(during).toBeDefined()
    expect(parent.store.get().sessionHooks.has(agentId)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Skill preloads
// ---------------------------------------------------------------------------

function promptSkill(name: string, body: string, calls: unknown[][] = []): Command {
  return {
    type: 'prompt',
    name,
    description: name,
    progressMessage: 'loading',
    contentLength: body.length,
    source: 'projectSettings',
    loadedFrom: 'skills',
    isHidden: false,
    getPromptForCommand: async (...args: unknown[]) => {
      calls.push(args)
      return [{ type: 'text', text: body }]
    },
  } as unknown as Command
}

function skillMessages(run: { cacheSafe?: { initialMessages: Message[] } }) {
  return run.cacheSafe!.initialMessages.filter(
    (m): m is UserMessage =>
      m.type === 'user' && m.isMeta === true && JSON.stringify(m.message.content).includes('<skill-format>'),
  )
}

describe('skill preloads', () => {
  test('a skill named in the frontmatter opens the run as a meta user message', async () => {
    const calls: unknown[][] = []
    track(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([promptSkill('helper', 'HELPER BODY', calls)]))
    const parent = makeParentContext([plainProbe()] as Tools)
    const run = await driveAgent({ parent, script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ skills: ['helper'] }) })
    const loaded = skillMessages(run)
    expect(loaded.length).toBe(1)
    const text = JSON.stringify(loaded[0]!.message.content)
    expect(text).toContain('<command-name>helper</command-name>')
    expect(text).toContain('HELPER BODY')
    expect(calls).toEqual([['', parent]])
    expect(wireOf(run)).toContain('HELPER BODY')
  })

  test('it is looked up in the directory the session works in, not where it started', async () => {
    const lookup = track(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([promptSkill('helper', 'HELPER BODY')]))
    setProjectRoot(dirname(harness.projectDir()))
    await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ skills: ['helper'] }) })
    expect(lookup).toHaveBeenCalledWith(harness.projectDir())
  })

  test("a bare name resolves through the agent's plugin prefix", async () => {
    track(
      spyOn(commands, 'getSkillToolCommands').mockResolvedValue([
        promptSkill('other:helper', 'WRONG PLUGIN'),
        promptSkill('myplug:helper', 'PLUGIN BODY'),
      ]),
    )
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ agentType: 'myplug:worker', skills: ['helper'] }),
    })
    const text = JSON.stringify(skillMessages(run).map(m => m.message.content))
    expect(text).toContain('PLUGIN BODY')
    expect(text).not.toContain('WRONG PLUGIN')
  })

  test('failing that, through any namespaced skill ending in :name', async () => {
    track(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([promptSkill('someplug:helper', 'SUFFIX BODY')]))
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ skills: ['helper'] }) })
    expect(JSON.stringify(skillMessages(run).map(m => m.message.content))).toContain('SUFFIX BODY')
  })

  test('a missing skill and a non-prompt one are skipped, the rest still load', async () => {
    const local = { type: 'local', name: 'notprompt', description: 'x', isHidden: false } as unknown as Command
    track(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([local, promptSkill('helper', 'HELPER BODY')]))
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ skills: ['missing', 'notprompt', 'helper'] }),
    })
    const loaded = skillMessages(run)
    expect(loaded.length).toBe(1)
    expect(JSON.stringify(loaded[0]!.message.content)).toContain('HELPER BODY')
  })

  test('no skills in the frontmatter, no lookup', async () => {
    const lookup = track(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([]))
    await driveAgent({ script: JUST_TEXT, tools: [plainProbe()] })
    expect(lookup).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Agent-specific MCP servers
// ---------------------------------------------------------------------------

describe('agent MCP servers', () => {
  function connected(name: string, cleanup: () => Promise<void> = async () => {}) {
    return { type: 'connected', name, cleanup, config: {} } as never
  }

  test('an inline server is connected as dynamic, its tools join the run, and it is cleaned up after', async () => {
    let cleaned = 0
    const connect = track(
      spyOn(mcpClient, 'connectToServer').mockImplementation((async (name: string) =>
        connected(name, async () => {
          cleaned++
        })) as never),
    )
    track(
      spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([stubTool({ name: 'mcp__agentsrv__t', result: 'x' })] as never),
    )
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ mcpServers: [{ agentsrv: { type: 'stdio', command: 'nothing' } }] as never }),
    })
    expect(connect).toHaveBeenCalledTimes(1)
    expect(connect.mock.calls[0]![0]).toBe('agentsrv')
    expect((connect.mock.calls[0]![1] as { scope: string }).scope).toBe('dynamic')
    expect(run.calls[0]!.toolNames).toEqual([PROBE, 'mcp__agentsrv__t'])
    expect(run.cacheSafe!.context.options.mcpClients.length).toBe(1)
    expect(cleaned).toBe(1)
  })

  test("an agent tool named like one the run has is sent once", async () => {
    track(spyOn(mcpClient, 'connectToServer').mockImplementation((async (name: string) => connected(name)) as never))
    track(spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([stubTool({ name: PROBE, result: 'dup' })] as never))
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ mcpServers: [{ agentsrv: { type: 'stdio', command: 'nothing' } }] as never }),
    })
    expect(run.calls[0]!.toolNames).toEqual([PROBE])
  })

  test('a server referenced by name is shared: connected, never cleaned up by the agent', async () => {
    let cleaned = 0
    track(spyOn(mcpConfig, 'getMcpConfigByName').mockReturnValue({ type: 'stdio', command: 'x', scope: 'user' } as never))
    track(
      spyOn(mcpClient, 'connectToServer').mockImplementation((async (name: string) =>
        connected(name, async () => {
          cleaned++
        })) as never),
    )
    track(spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([] as never))
    const run = await driveAgent({ script: JUST_TEXT, tools: [plainProbe()], agentDefinition: agent({ mcpServers: ['shared'] }) })
    expect(run.cacheSafe!.context.options.mcpClients.length).toBe(1)
    expect(cleaned).toBe(0)
  })

  test('an unknown name and a spec with two keys are skipped without connecting', async () => {
    const connect = track(spyOn(mcpClient, 'connectToServer').mockImplementation((async (name: string) => connected(name)) as never))
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({
        mcpServers: ['no-such-server-anywhere', { a: { type: 'stdio', command: 'x' }, b: { type: 'stdio', command: 'y' } }] as never,
      }),
    })
    expect(connect).not.toHaveBeenCalled()
    expect(run.cacheSafe!.context.options.mcpClients).toEqual([])
  })

  test('a server that fails to connect is kept as a client but gives no tools', async () => {
    track(spyOn(mcpClient, 'connectToServer').mockImplementation((async (name: string) => ({ type: 'failed', name, config: {} })) as never))
    const fetch = track(spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([] as never))
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ mcpServers: [{ agentsrv: { type: 'stdio', command: 'nothing' } }] as never }),
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(run.cacheSafe!.context.options.mcpClients.length).toBe(1)
    expect(run.calls[0]!.toolNames).toEqual([PROBE])
  })

  test('a cleanup that throws does not fail the run', async () => {
    track(
      spyOn(mcpClient, 'connectToServer').mockImplementation((async (name: string) =>
        connected(name, async () => {
          throw new Error('cleanup boom')
        })) as never),
    )
    track(spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([] as never))
    const run = await driveAgent({
      script: JUST_TEXT,
      tools: [plainProbe()],
      agentDefinition: agent({ mcpServers: [{ agentsrv: { type: 'stdio', command: 'nothing' } }] as never }),
    })
    expect(run.error).toBeUndefined()
    expect(run.requests.length).toBe(1)
  })
})
