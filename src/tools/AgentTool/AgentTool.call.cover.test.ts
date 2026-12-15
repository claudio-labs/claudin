// Cover for AgentTool.call(), written ahead of the split of AgentTool.tsx into
// agentInputSchema / agentSelection / agentCallPrompt / agentRunPrep /
// asyncAgentCall / syncAgentCall. Every test drives the real call() through
// the real runAgent, query loop and LocalAgentTask lifecycle; only the model
// is fake (runAgentHarness's scripted model), so what is pinned here is what
// the parent sees: the returned data, the progress it is handed, the tasks and
// notifications it gets, and what the child model was sent.
//
// Seams: spyOn on module namespaces, restored after each test — the worktree
// barrel (no git repo in the temp project), spawnTeammate (no tmux), the two
// summarizers (they would fork a second model call), isForkSubagentEnabled
// (FORK_SUBAGENT is a build flag that reads false under bun test, so the fork
// path is reached by turning the gate on here), `sleep` (the MCP wait), and
// Date.now (the 2 s background hint).
//
// Not reachable here: the coordinator terms (`feature('COORDINATOR_MODE')`
// reads false, so `isCoordinator` is always false), the handoff warning of
// both paths (`feature('TRANSCRIPT_CLASSIFIER')`), and the branch where
// background tasks are disabled — `isBackgroundTasksDisabled` is read from
// CLAUDIN_DISABLE_BACKGROUND_TASKS once, when AgentTool.tsx loads.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// AgentTool first: agentToolUtils <-> AgentTool form an init cycle (see
// agentToolUtils.test.ts).
import { AgentTool } from 'src/tools/AgentTool/AgentTool.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import { EXPLORE_AGENT } from 'src/tools/AgentTool/built-in/exploreAgent.js'
import * as forkSubagent from 'src/tools/AgentTool/forkSubagent.js'
import { _resetForkGateForTesting } from 'src/tools/AgentTool/forkGate.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import * as spawnMultiAgent from 'src/tools/AgentTool/spawnMultiAgent.js'
import { getAgentColor } from 'src/tools/AgentTool/agentColorManager.js'
import {
  allowAll,
  installScriptedModel,
  makeParentContext,
  type ModelStep,
  type ParentContext,
  PROBE,
  plainProbe,
  useRunAgentHarness,
} from 'src/tools/AgentTool/__testutils__/runAgentHarness.js'
import { stubTool } from 'src/agent/cache/__testutils__/loopHarness.js'
import { createTeammateContext, runWithTeammateContext } from 'src/agent/coordinator/teammateContext.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { NO_RESPONSE_REQUESTED } from 'src/agent/messages/constants.js'
import { getCommandQueueSnapshot } from 'src/agent/messageQueueManager.js'
import { clearAgentPlanSlug, getAgentPlanSlug, setAgentPlanSlug } from 'src/agent/planDossier.js'
import { clearPlanSlug, getPlanFilePath, setPlanSlug } from 'src/agent/plans/plans.js'
import * as prompts from 'src/agent/prompts/prompts.js'
import * as agentModel from 'src/providers/model/agent.js'
import { getQuerySourceForAgent } from 'src/agent/promptCategory.js'
import { drainSdkEvents } from 'src/agent/sdkEventQueue.js'
import * as agentSummary from 'src/agent/summary/agentSummary.js'
import * as systemPromptType from 'src/agent/systemPromptType.js'
import * as effectiveSystemPrompt from 'src/agent/systemPrompt.js'
import { backgroundAgentTask, isLocalAgentTask } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import * as localAgentTask from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import { cleanupTaskOutput, getTaskOutputPath } from 'src/agent/tasks/diskOutput.js'
import { evictTerminalTask, PANEL_GRACE_MS } from 'src/agent/tasks/framework.js'
import {
  getSessionId,
  setIsInteractive,
  setSdkAgentProgressSummariesEnabled,
} from 'src/platform/bootstrap/state.js'
import { resetGlobalConfigForTests, saveGlobalConfig } from 'src/platform/config/config.js'
import { readAgentMetadata } from 'src/sessions/sessionStorage.js'
import { AbortError } from 'src/shared/errors.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import * as sleepModule from 'src/shared/sleep.js'
import type { AssistantMessage, Message } from 'src/shared/types/message.js'
import { getDefaultAppState, type AppState } from 'src/terminal/state/AppStateStore.js'
import type { Tool, ToolUseContext, Tools } from 'src/tools/Tool.js'
import * as worktree from 'src/vcs/git/worktree.js'

const env = useRunAgentHarness()

// ---------------------------------------------------------------------------
// Isolation beyond the harness
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS',
  'CLAUDIN_AUTO_BACKGROUND_TASKS',
  'CLAUDIN_FORK_MAX_PARENT_TOKENS',
] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))

const spies: Array<{ mockRestore: () => void }> = []
function track<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy)
  return spy
}
const outputs = new Set<string>()

beforeEach(() => {
  drainSdkEvents()
})

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetForkGateForTesting()
  resetGlobalConfigForTests()
  drainSdkEvents()
  for (const id of outputs) await cleanupTaskOutput(id)
  outputs.clear()
})

// ---------------------------------------------------------------------------
// Driving call()
// ---------------------------------------------------------------------------

const HELPER: AgentDefinition = {
  agentType: 'helper',
  whenToUse: 'helps',
  tools: ['*'],
  source: 'userSettings',
  getSystemPrompt: () => 'HELPER SYSTEM PROMPT',
}

/** A parent whose MCP tools carry the probe: the worker pool is assembled from them. */
function parentWith(opts: {
  agents?: AgentDefinition[]
  tools?: Tool[]
  mcpTools?: Tool[]
  appState?: Partial<AppState>
  overrides?: Partial<ToolUseContext>
} = {}): ParentContext {
  const base = getDefaultAppState()
  return makeParentContext((opts.tools ?? [plainProbe()]) as Tools, {
    appState: {
      ...base,
      ...opts.appState,
      mcp: { ...base.mcp, tools: opts.mcpTools ?? [plainProbe()], ...opts.appState?.mcp },
    } as AppState,
    agents: opts.agents ?? [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT, HELPER],
    overrides: opts.overrides,
  })
}

/** The parent's own turn: the assistant message that holds this Agent call. */
function parentTurn(): AssistantMessage {
  return createAssistantMessage({
    content: [
      { type: 'text', text: 'delegating' },
      { type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: { description: 'd', prompt: 'p' } },
    ] as never,
  })
}

type Progress = { toolUseID: string; data: Record<string, unknown> }

type CallOpts = {
  parent?: ParentContext
  script?: readonly ModelStep[]
  beforeRequest?: (index: number, args: { options: unknown }) => void
  assistant?: AssistantMessage | null
  /** Call without an onProgress callback, as a programmatic caller does. */
  noProgress?: boolean
}

async function callAgent(input: Record<string, unknown>, opts: CallOpts = {}) {
  const parent = opts.parent ?? parentWith()
  const model = installScriptedModel(
    opts.script ?? [{ text: 'CHILD DONE' }],
    [plainProbe()] as Tools,
    opts.beforeRequest as never,
  )
  const progress: Progress[] = []
  const assistant = opts.assistant === null ? undefined : (opts.assistant ?? parentTurn())
  const result = await AgentTool.call(
    { description: 'look around', prompt: 'do the thing', ...input } as never,
    parent,
    allowAll,
    assistant as AssistantMessage,
    opts.noProgress ? undefined : p => void progress.push(p as unknown as Progress),
  )
  const data = result.data as unknown as Record<string, unknown>
  if (typeof data.agentId === 'string') outputs.add(data.agentId)
  return { data, model, parent, progress, assistant }
}

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 500; i++) {
    const value = await probe()
    if (value !== undefined) return value
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** The task notification the lifecycle queued for this agent. */
function notificationFor(agentId: string): Promise<string> {
  return waitFor('the task notification', () => {
    const cmd = getCommandQueueSnapshot().find(
      c => typeof c.value === 'string' && c.value.includes(`<task-id>${agentId}</task-id>`),
    )
    return cmd?.value as string | undefined
  })
}

function textOf(m: Message): string {
  return JSON.stringify(m.type === 'user' || m.type === 'assistant' ? m.message.content : m)
}

type TaskView = { status: string; isBackgrounded?: boolean; parentAgentId?: string; progress?: Record<string, unknown> }

function taskOf(parent: ParentContext, id: string): TaskView | undefined {
  return parent.store.get().tasks[id] as unknown as TaskView | undefined
}

function runningAgentTaskId(parent: ParentContext): string {
  const entry = Object.entries(parent.store.get().tasks).find(
    ([, t]) => isLocalAgentTask(t) && t.status === 'running',
  )
  if (!entry) throw new Error('no running agent task')
  return entry[0]
}

type SdkNotification = { subtype: string; status?: string; task_id?: string; summary?: string; tool_use_id?: string; usage?: Record<string, number> }

function sdkEvents(subtype: string): SdkNotification[] {
  return (drainSdkEvents() as unknown as SdkNotification[]).filter(e => e.subtype === subtype)
}

// ---------------------------------------------------------------------------
// The inline (sync) path
// ---------------------------------------------------------------------------

describe('an inline agent', () => {
  test("runs Code by default and returns its report with the prompt and the agent's identity", async () => {
    const { data, model } = await callAgent({})
    expect(data.status).toBe('completed')
    expect(data.prompt).toBe('do the thing')
    expect(data.agentType).toBe('Code')
    expect(data.content).toEqual([{ type: 'text', text: 'CHILD DONE' }])
    expect(data.agentId).toBe(model.calls[0]!.agentId)
    expect(data.worktreePath).toBeUndefined()
    expect(model.calls[0]!.querySource).toBe(getQuerySourceForAgent('Code', true))
    expect(textOf(model.requests[0]!.messages.at(-1)!)).toContain('do the thing')
  })

  test("the parent's own querySource wins over the agent's", async () => {
    const parent = parentWith({ overrides: { options: { ...parentWith().options, querySource: 'repl_main_thread' } } as never })
    const { model } = await callAgent({}, { parent })
    expect(model.calls[0]!.querySource).toBe('repl_main_thread')
  })

  test('the first progress tick carries the prompt, keyed by the parent message id', async () => {
    const { progress, assistant, data } = await callAgent({})
    expect(progress[0]!.toolUseID).toBe(`agent_${assistant!.message.id}`)
    expect(progress[0]!.data.type).toBe('agent_progress')
    expect(progress[0]!.data.prompt).toBe('do the thing')
    expect(progress[0]!.data.agentId).toBe(data.agentId)
    expect(textOf(progress[0]!.data.message as Message)).toContain('do the thing')
  })

  test('a programmatic caller with no parent turn still gets its progress, keyed by the agent', async () => {
    const { progress, data } = await callAgent({}, {
      assistant: null,
      script: [{ tools: [{ name: PROBE, input: {} }] }, { text: 'after the probe' }],
    })
    expect(data.status).toBe('completed')
    // The prompt tick, then the child's tool_use and tool_result.
    const ticks = progress.filter(p => p.data.type === 'agent_progress')
    expect(ticks).toHaveLength(3)
    for (const tick of ticks) expect(tick.toolUseID).toBe(`agent_${data.agentId}`)
  })

  test('is a foreground task while it runs, under its spawner, and gone after', async () => {
    const parentAgent = 'a0000000000000001'
    let during: TaskView | undefined
    const parent = parentWith({ overrides: { agentId: parentAgent, toolUseId: 'toolu_parent' } as never })
    const { data } = await callAgent({}, {
      parent,
      beforeRequest: () => {
        during = taskOf(parent, runningAgentTaskId(parent))
      },
    })
    expect(during).toMatchObject({ status: 'running', isBackgrounded: false, parentAgentId: parentAgent })
    expect(taskOf(parent, data.agentId as string)).toBeUndefined()
  })

  test("a name points the registry at the inline agent", async () => {
    const parent = parentWith()
    const { data } = await callAgent({ name: 'scout' }, { parent })
    expect(parent.store.get().agentNameRegistry.get('scout')).toBe(data.agentId as never)
  })

  test("forwards the child's tool traffic and shell progress, and counts its output", async () => {
    const shell = stubTool({
      name: 'mcp__probe__shell',
      result: 'shell out',
      progress: [{ type: 'bash_progress', output: 'tick', fullOutput: 'tick', elapsedTimeSeconds: 1, totalLines: 1 }],
    })
    const lengths: number[] = []
    let total = 0
    const parent = parentWith({
      mcpTools: [plainProbe(), shell],
      overrides: {
        setResponseLength: (f: (n: number) => number) => {
          total = f(total)
          lengths.push(total)
        },
      } as never,
    })
    let midRun: TaskView | undefined
    const { progress, assistant } = await callAgent({}, {
      parent,
      script: [{ tools: [{ name: 'mcp__probe__shell', input: {} }] }, { text: 'after the shell' }],
      beforeRequest: i => {
        if (i === 1) midRun = taskOf(parent, runningAgentTaskId(parent))
      },
    })
    const agentTicks = progress.filter(p => p.data.type === 'agent_progress')
    const blocks = agentTicks.slice(1).map(p => (p.data.message as { message: { content: Array<{ type: string }> } }).message.content[0]!.type)
    expect(blocks).toEqual(['tool_use', 'tool_result'])
    for (const tick of agentTicks.slice(1)) {
      expect(tick.toolUseID).toBe(`agent_${assistant!.message.id}`)
      expect(tick.data.prompt).toBe('')
    }
    const shellTicks = progress.filter(p => p.data.type === 'bash_progress')
    expect(shellTicks).toEqual([{ toolUseID: 'progress_mcp__probe__shell_0', data: expect.objectContaining({ output: 'tick' }) }])
    expect(lengths.length).toBeGreaterThan(0)
    expect(total).toBeGreaterThan(0)
    expect(midRun?.progress).toMatchObject({ toolUseCount: 1 })
    expect(sdkEvents('task_progress').some(e => (e as unknown as { last_tool_name?: string }).last_tool_name === 'mcp__probe__shell')).toBe(true)
  })

  test('tells SDK consumers it completed, with its usage', async () => {
    const parent = parentWith({ overrides: { toolUseId: 'toolu_sdk' } as never })
    const { data } = await callAgent({}, { parent })
    const [done] = sdkEvents('task_notification')
    expect(done).toMatchObject({ task_id: data.agentId, status: 'completed', summary: 'look around', tool_use_id: 'toolu_sdk' })
    expect(Object.keys(done!.usage!).sort()).toEqual(['duration_ms', 'tool_uses', 'total_tokens'])
  })

  test('after 2 s it shows the background hint, and clears it when done', async () => {
    const shown: unknown[] = []
    const parent = parentWith({ overrides: { setToolJSX: (jsx: unknown) => void shown.push(jsx) } as never })
    const realNow = Date.now.bind(Date)
    let offset = 0
    track(spyOn(Date, 'now').mockImplementation(() => realNow() + offset))
    await callAgent({}, {
      parent,
      script: [{ tools: [{ name: PROBE, input: {} }] }, { text: 'late' }],
      beforeRequest: () => {
        offset += 5_000
      },
    })
    expect(shown.length).toBe(2)
    expect(shown[0]).toMatchObject({ shouldHidePromptInput: false, shouldContinueAnimation: true, showSpinner: true })
    expect(shown[1]).toBeNull()
  })

  test("an error after the child has spoken returns what it said, reported failed", async () => {
    // The scripted model streams one message per block: thinking, then text.
    // Failing on the second leaves both in the agent's messages.
    let counted = 0
    const parent = parentWith({
      overrides: {
        setResponseLength: () => {
          if (++counted === 2) throw new Error('parent bookkeeping broke')
        },
      } as never,
    })
    const { data } = await callAgent({}, { parent })
    expect(data.status).toBe('completed')
    expect(data.content).toEqual([{ type: 'text', text: 'CHILD DONE' }])
    expect(sdkEvents('task_notification')[0]?.status).toBe('failed')
  })

  test('an error before the child has spoken is rethrown', async () => {
    setSdkAgentProgressSummariesEnabled(true)
    track(spyOn(agentSummary, 'startAgentSummarization').mockImplementation(() => {
      throw new Error('summary could not start')
    }))
    await expect(callAgent({})).rejects.toThrow('summary could not start')
    expect(sdkEvents('task_notification')[0]?.status).toBe('failed')
  })

  test('an AbortError out of the loop is rethrown and reported stopped', async () => {
    const parent = parentWith({
      overrides: {
        setResponseLength: () => {
          throw new AbortError()
        },
      } as never,
    })
    await expect(callAgent({}, { parent })).rejects.toBeInstanceOf(AbortError)
    expect(sdkEvents('task_notification')[0]?.status).toBe('stopped')
  })

  test("the parent's abort stops the child: call() rethrows it, reported stopped", async () => {
    const parent = parentWith()
    await expect(
      callAgent({}, { parent, beforeRequest: () => parent.abortController.abort() }),
    ).rejects.toBeInstanceOf(AbortError)
    expect(sdkEvents('task_notification')[0]?.status).toBe('stopped')
  })

  test('a child whose last message is a synthetic marker completed, with nothing to report', async () => {
    const { data } = await callAgent({}, { script: [{ text: NO_RESPONSE_REQUESTED }] })
    expect(data.status).toBe('completed')
    expect(data.content).toEqual([])
    // What SDK consumers were told.
    expect(sdkEvents('task_notification')[0]?.status).toBe('completed')
  })

  test('a marker the run ends on under an abort is still an abort', async () => {
    // The parent aborts while an ordinary error ends the loop, so it is the
    // marker, not an AbortError, that says the run was cut short.
    let counted = 0
    const parent: ParentContext = parentWith({
      overrides: {
        setResponseLength: () => {
          if (++counted < 2) return
          parent.abortController.abort()
          throw new Error('parent bookkeeping broke')
        },
      } as never,
    })
    await expect(callAgent({}, { parent, script: [{ text: NO_RESPONSE_REQUESTED }] })).rejects.toBeInstanceOf(AbortError)
  })

  test('progress summaries start with the run and stop when it ends', async () => {
    setSdkAgentProgressSummariesEnabled(true)
    const stop = { calls: 0 }
    const start = track(spyOn(agentSummary, 'startAgentSummarization').mockImplementation(() => ({
      stop: () => void stop.calls++,
    })))
    const { data } = await callAgent({})
    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0]![0]).toBe(data.agentId as string)
    expect(start.mock.calls[0]![1]).toBe(data.agentId as never)
    expect(stop.calls).toBeGreaterThanOrEqual(1)
  })

  describe('result summary (opt-in)', () => {
    beforeEach(() => {
      saveGlobalConfig(c => ({ ...c, summarizeSubagentResult: true }))
    })

    test("replaces the child's report with the summary", async () => {
      const summarize = track(spyOn(agentSummary, 'summarizeAgentResult').mockResolvedValue('SHORT VERSION'))
      const { data } = await callAgent({})
      expect(data.content).toEqual([{ type: 'text', text: 'SHORT VERSION' }])
      const [params, messages] = summarize.mock.calls[0]!
      expect(params.systemPrompt.length).toBeGreaterThan(0)
      expect(messages.some(m => m.type === 'assistant')).toBe(true)
    })

    test('no summary keeps the raw report', async () => {
      track(spyOn(agentSummary, 'summarizeAgentResult').mockResolvedValue(null))
      const { data } = await callAgent({})
      expect(data.content).toEqual([{ type: 'text', text: 'CHILD DONE' }])
    })

    test('a one-shot built-in is never summarized', async () => {
      const summarize = track(spyOn(agentSummary, 'summarizeAgentResult').mockResolvedValue('SHORT'))
      const { data } = await callAgent({ subagent_type: 'Explore' })
      expect(summarize).not.toHaveBeenCalled()
      expect(data.content).toEqual([{ type: 'text', text: 'CHILD DONE' }])
    })

    test('a parent aborted by the time the child is done skips it', async () => {
      const summarize = track(spyOn(agentSummary, 'summarizeAgentResult').mockResolvedValue('SHORT'))
      const parent = parentWith()
      // The last thing before the summary is the worktree cleanup.
      const path = join(env.tmpRoot(), 'wt')
      await mkdir(path, { recursive: true })
      track(spyOn(worktree, 'createAgentWorktree').mockResolvedValue({ worktreePath: path, headCommit: 'h' } as never))
      track(spyOn(worktree, 'hasWorktreeChanges').mockImplementation(async () => {
        parent.abortController.abort()
        return true
      }))
      const { data } = await callAgent({ isolation: 'worktree' }, { parent })
      expect(summarize).not.toHaveBeenCalled()
      expect(data.content).toEqual([{ type: 'text', text: 'CHILD DONE' }])
    })
  })
})

// ---------------------------------------------------------------------------
// Which spawns run inline, which go to the background
// ---------------------------------------------------------------------------

describe('run_in_background and the auto-background toggle', () => {
  test('a non-interactive session ignores run_in_background: the agent runs inline', async () => {
    const { data } = await callAgent({ run_in_background: true })
    expect(data.status).toBe('completed')
  })

  test('inside a sub-agent every spawn runs inline, run_in_background included', async () => {
    setIsInteractive(true)
    const parent = parentWith({ overrides: { agentId: 'a0000000000000002' } as never })
    const { data } = await callAgent({ run_in_background: true }, { parent })
    expect(data.status).toBe('completed')
  })

  test('the toggle sends a plain spawn to the background', async () => {
    setIsInteractive(true)
    saveGlobalConfig(c => ({ ...c, autoBackgroundAgentsEnabled: true }))
    const { data } = await callAgent({})
    expect(data.status).toBe('async_launched')
    await notificationFor(data.agentId as string)
  })

  test('CLAUDIN_AUTO_BACKGROUND_TASKS forces the toggle on', async () => {
    setIsInteractive(true)
    process.env.CLAUDIN_AUTO_BACKGROUND_TASKS = '1'
    const { data } = await callAgent({})
    expect(data.status).toBe('async_launched')
    await notificationFor(data.agentId as string)
  })

  test('the toggle leaves a one-shot built-in and an explicit false inline', async () => {
    setIsInteractive(true)
    saveGlobalConfig(c => ({ ...c, autoBackgroundAgentsEnabled: true }))
    expect((await callAgent({ subagent_type: 'Explore' })).data.status).toBe('completed')
    expect((await callAgent({ run_in_background: false })).data.status).toBe('completed')
  })

  test('the toggle does nothing in a non-interactive session', async () => {
    saveGlobalConfig(c => ({ ...c, autoBackgroundAgentsEnabled: true }))
    expect((await callAgent({})).data.status).toBe('completed')
  })

  test('an in-process teammate never auto-backgrounds', async () => {
    setIsInteractive(true)
    saveGlobalConfig(c => ({ ...c, autoBackgroundAgentsEnabled: true }))
    const { data } = await asInProcessTeammate(() => callAgent({}))
    expect(data.status).toBe('completed')
  })

  test('where the toggle may act, the foreground task gets the 120 s timer; where it may not, none', async () => {
    process.env.CLAUDIN_AUTO_BACKGROUND_TASKS = '1'
    const register = track(spyOn(localAgentTask, 'registerAgentForeground'))
    // Non-interactive: the toggle cannot launch async, so the plain spawn runs
    // inline with the timer; Explore is a one-shot built-in and gets none.
    await callAgent({})
    await callAgent({ subagent_type: 'Explore' })
    expect(register.mock.calls.map(c => c[0].autoBackgroundMs)).toEqual([120_000, undefined])
  })

  test('without the env var there is no timer', async () => {
    const register = track(spyOn(localAgentTask, 'registerAgentForeground'))
    await callAgent({})
    expect(register.mock.calls[0]![0].autoBackgroundMs).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// The background (async) path
// ---------------------------------------------------------------------------

describe('a background agent', () => {
  beforeEach(() => {
    setIsInteractive(true)
  })

  test('returns async_launched at once and notifies its report when done', async () => {
    const parent = parentWith({ overrides: { toolUseId: 'toolu_bg' } as never })
    const { data } = await callAgent({ run_in_background: true }, { parent })
    expect(data).toEqual({
      isAsync: true,
      status: 'async_launched',
      agentId: data.agentId,
      description: 'look around',
      prompt: 'do the thing',
      outputFile: getTaskOutputPath(data.agentId as string),
      canReadOutputFile: false,
    })
    const notification = await notificationFor(data.agentId as string)
    expect(notification).toContain('Agent "look around" completed')
    expect(notification).toContain('CHILD DONE')
    expect(notification).toContain('toolu_bg')
    await waitFor('completed', () => (taskOf(parent, data.agentId as string)?.status === 'completed' ? true : undefined))
  })

  test('canReadOutputFile says whether the parent holds Read or Bash', async () => {
    const parent = parentWith({ tools: [plainProbe(), stubTool({ name: 'Read', result: 'x' })] })
    const { data } = await callAgent({ run_in_background: true }, { parent })
    expect(data.canReadOutputFile).toBe(true)
    await notificationFor(data.agentId as string)
  })

  test('a name points the registry at the background agent', async () => {
    const parent = parentWith()
    const { data } = await callAgent({ run_in_background: true, name: 'bg-scout' }, { parent })
    expect(parent.store.get().agentNameRegistry.get('bg-scout')).toBe(data.agentId as never)
    await notificationFor(data.agentId as string)
  })

  test('an agent defined with background: true goes async unasked', async () => {
    const bg: AgentDefinition = { ...HELPER, agentType: 'always-bg', background: true }
    const { data } = await callAgent({ subagent_type: 'always-bg' }, { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, bg] }) })
    expect(data.status).toBe('async_launched')
    await notificationFor(data.agentId as string)
  })

  test('runs as its own agent id, under the task, in the spawner\'s tree', async () => {
    const parent = parentWith({ tools: [plainProbe()] })
    const { data, model } = await callAgent({ run_in_background: true }, { parent })
    await notificationFor(data.agentId as string)
    expect(model.calls[0]!.agentId).toBe(data.agentId as string)
  })

  test('with progress summaries on, the lifecycle starts them for the task', async () => {
    setSdkAgentProgressSummariesEnabled(true)
    const start = track(spyOn(agentSummary, 'startAgentSummarization').mockImplementation(() => ({ stop: () => {} })))
    const { data } = await callAgent({ run_in_background: true })
    await notificationFor(data.agentId as string)
    expect(start.mock.calls[0]![0]).toBe(data.agentId as string)
  })
})

// ---------------------------------------------------------------------------
// An inline agent sent to the background mid-run
// ---------------------------------------------------------------------------

describe('an inline agent backgrounded while it runs', () => {
  function backgroundOnRequest(parent: ParentContext, at = 0) {
    return (i: number) => {
      if (i === at) backgroundAgentTask(runningAgentTaskId(parent), parent.getAppState, parent.setAppState)
    }
  }
  const backgroundOnFirstRequest = (parent: ParentContext) => backgroundOnRequest(parent, 0)

  test('returns async_launched under its inline id and finishes in the background', async () => {
    const parent = parentWith({ overrides: { toolUseId: 'toolu_bgmid' } as never })
    const { data, model } = await callAgent({}, {
      parent,
      script: [
        { tools: [{ name: PROBE, input: {} }] },
        { text: 'FOREGROUND ANSWER' },
        { tools: [{ name: PROBE, input: {} }] },
        { text: 'BACKGROUND ANSWER' },
      ],
      // After one tool round in the foreground.
      beforeRequest: backgroundOnRequest(parent, 1),
    })
    expect(data).toMatchObject({ isAsync: true, status: 'async_launched', description: 'look around', prompt: 'do the thing', canReadOutputFile: false })
    expect(data.outputFile).toBe(getTaskOutputPath(data.agentId as string))
    expect(data.agentId).toBe(model.calls[0]!.agentId)
    const notification = await notificationFor(data.agentId as string)
    expect(notification).toContain('Agent "look around" completed')
    expect(notification).toContain('BACKGROUND ANSWER')
    expect(notification).toContain('toolu_bgmid')
    // The foreground round is kept: two tool uses in all.
    expect(notification).toContain('<tool_uses>2</tool_uses>')
    expect(notification).not.toContain('FOREGROUND ANSWER')
    const task = await waitFor('completed', () => {
      const t = taskOf(parent, data.agentId as string)
      return t?.status === 'completed' ? t : undefined
    })
    expect(task.isBackgrounded).toBe(true)
    // Its progress counts the foreground round too.
    expect(task.progress).toMatchObject({ toolUseCount: 2 })
    // The continuation is a new run from the original prompt.
    expect(model.requests).toHaveLength(4)
    expect(model.requests[2]!.messages.map(textOf).join('\n')).not.toContain('toolu_')
    expect(textOf(model.requests[2]!.messages.at(-1)!)).toContain('do the thing')
    // The foreground run's end is no SDK task_notification: the backgrounded
    // run reports, through the task notification above.
    expect(sdkEvents('task_notification')).toEqual([])
  })

  test('a failure of the background continuation is notified as failed', async () => {
    setSdkAgentProgressSummariesEnabled(true)
    let starts = 0
    track(spyOn(agentSummary, 'startAgentSummarization').mockImplementation(() => {
      starts++
      if (starts > 1) throw new Error('continuation broke')
      return { stop: () => {} }
    }))
    const parent = parentWith()
    const { data } = await callAgent({}, { parent, beforeRequest: backgroundOnFirstRequest(parent) })
    const notification = await notificationFor(data.agentId as string)
    expect(notification).toContain('Agent "look around" failed: continuation broke')
    expect(taskOf(parent, data.agentId as string)?.status).toBe('failed')
  })

  test('an abort of the background continuation is notified as stopped', async () => {
    setSdkAgentProgressSummariesEnabled(true)
    let starts = 0
    track(spyOn(agentSummary, 'startAgentSummarization').mockImplementation(() => {
      starts++
      if (starts > 1) throw new AbortError()
      return { stop: () => {} }
    }))
    const parent = parentWith()
    const { data } = await callAgent({}, { parent, beforeRequest: backgroundOnFirstRequest(parent) })
    const notification = await notificationFor(data.agentId as string)
    expect(notification).toContain('Agent "look around" was stopped')
    expect(taskOf(parent, data.agentId as string)?.status).toBe('killed')
  })

  test('a background signal for a task the parent no longer holds neither spins nor drops a message', async () => {
    // chat:killAgents kills the inline agent's task while its run goes on (it
    // shares the parent's abort), the footer panel evicts the task once the
    // grace period is over, and then the auto-background timer fires: it
    // resolves the signal with no task left to mark. Compressed here — the
    // 120 s timer at 1 ms, the kill and the eviction right at registration.
    process.env.CLAUDIN_AUTO_BACKGROUND_TASKS = '1'
    const realNow = Date.now.bind(Date)
    let offset = 0
    track(spyOn(Date, 'now').mockImplementation(() => realNow() + offset))
    const register = localAgentTask.registerAgentForeground
    track(spyOn(localAgentTask, 'registerAgentForeground').mockImplementation(args => {
      expect(args.autoBackgroundMs).toBe(120_000)
      const registration = register({ ...args, autoBackgroundMs: 1 })
      localAgentTask.killAsyncAgent(registration.taskId, args.setAppState)
      localAgentTask.markAgentsNotified(registration.taskId, args.setAppState)
      offset = PANEL_GRACE_MS + 1
      evictTerminalTask(registration.taskId, args.setAppState)
      offset = 0
      return registration
    }))
    const SLOW = 'mcp__probe__slow'
    const parent = parentWith({ mcpTools: [plainProbe(), stubTool({ name: SLOW, result: 'slow result', delayMs: 50 })] })
    // A loop spinning on microtasks never lets a timer run, test timeouts
    // included: count the parent's state reads and stop it from inside.
    const SPIN_LIMIT = 10_000
    const read = parent.getAppState
    let reads = 0
    parent.getAppState = () => {
      if (++reads === SPIN_LIMIT) throw new Error('the wait loop spun')
      return read()
    }
    const { data } = await callAgent({}, { parent, script: [{ tools: [{ name: SLOW, input: {} }] }, { text: 'CHILD DONE' }] })
    expect(reads).toBeLessThan(SPIN_LIMIT)
    expect(taskOf(parent, data.agentId as string)).toBeUndefined()
    expect(data.status).toBe('completed')
    expect(data.content).toEqual([{ type: 'text', text: 'CHILD DONE' }])
    // The tool round sent before the signal fired is still in the report.
    expect(data.totalToolUseCount).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Agent selection
// ---------------------------------------------------------------------------

describe('which agent runs', () => {
  test('an unknown type is refused, listing the ones there are', async () => {
    await expect(callAgent({ subagent_type: 'Nope' })).rejects.toThrow(
      "Agent type 'Nope' not found. Available agents: Code, Explore, helper",
    )
  })

  test('a type denied by a rule is refused, naming the rule and its source', async () => {
    const base = getDefaultAppState()
    const parent = parentWith({
      appState: {
        toolPermissionContext: { ...base.toolPermissionContext, alwaysDenyRules: { localSettings: ['Agent(Explore)'] } },
      } as never,
    })
    await expect(callAgent({ subagent_type: 'Explore' }, { parent })).rejects.toThrow(
      "Agent type 'Explore' has been denied by permission rule 'Agent(Explore)' from localSettings.",
    )
  })

  test('allowedAgentTypes narrows what can be picked', async () => {
    const parent = parentWith()
    parent.options.agentDefinitions.allowedAgentTypes = ['Code', 'helper']
    await expect(callAgent({ subagent_type: 'Nope' }, { parent })).rejects.toThrow(
      "Agent type 'Nope' not found. Available agents: Code, helper",
    )
    // An existing type outside the list is refused for that reason, not as
    // denied by a rule no settings hold.
    await expect(callAgent({ subagent_type: 'Explore' }, { parent })).rejects.toThrow(
      "Agent type 'Explore' is not in this agent's allowed agent types (Agent(Code, helper)). Available agents: Code, helper",
    )
  })

  test('a deny rule still names itself when allowedAgentTypes lists the type', async () => {
    const base = getDefaultAppState()
    const parent = parentWith({
      appState: {
        toolPermissionContext: { ...base.toolPermissionContext, alwaysDenyRules: { userSettings: ['Agent(helper)'] } },
      } as never,
    })
    parent.options.agentDefinitions.allowedAgentTypes = ['Code', 'helper']
    await expect(callAgent({ subagent_type: 'helper' }, { parent })).rejects.toThrow(
      "Agent type 'helper' has been denied by permission rule 'Agent(helper)' from userSettings.",
    )
  })

  test("the picked agent's own system prompt is sent, with the environment appended", async () => {
    const { model, data } = await callAgent({ subagent_type: 'helper' })
    expect(data.agentType).toBe('helper')
    expect(model.calls[0]!.systemPrompt[0]).toBe('HELPER SYSTEM PROMPT')
    expect(model.calls[0]!.systemPrompt.length).toBeGreaterThan(1)
    expect(model.calls[0]!.querySource).toBe(getQuerySourceForAgent('helper', false))
  })

  test('a system prompt that throws is logged and left to runAgent', async () => {
    let calls = 0
    const flaky: AgentDefinition = {
      ...HELPER,
      agentType: 'flaky',
      getSystemPrompt: () => {
        calls++
        if (calls === 1) throw new Error('no prompt yet')
        return 'FLAKY SECOND TRY'
      },
    }
    const { model } = await callAgent({ subagent_type: 'flaky' }, { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, flaky] }) })
    expect(calls).toBe(2)
    expect(model.calls[0]!.systemPrompt.join('\n')).toContain('FLAKY SECOND TRY')
  })

  test('a predefined color is assigned to the agent type', async () => {
    const colored: AgentDefinition = { ...HELPER, agentType: 'colored', color: 'purple' }
    await callAgent({ subagent_type: 'colored' }, { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, colored] }) })
    expect(getAgentColor('colored')).toBe('purple_FOR_SUBAGENTS_ONLY')
  })

  test('readOnly and effort reach the run and are recorded for a resume', async () => {
    const { data, model } = await callAgent({ readOnly: true, effort: 'low' })
    expect(model.calls[0]!.toolNames).not.toContain('Write')
    const meta = await waitFor('metadata', () => readAgentMetadata(data.agentId as never).then(m => m ?? undefined))
    expect(meta).toMatchObject({ agentType: 'Code', description: 'look around', readOnly: true, effort: 'low', toolFilter: 'sync' })
  })

  test('without them nothing is recorded for either', async () => {
    const { data, model } = await callAgent({})
    expect(model.calls[0]!.toolNames).toContain('Write')
    const meta = await waitFor('metadata', () => readAgentMetadata(data.agentId as never).then(m => m ?? undefined))
    expect(meta).toEqual({ agentType: 'Code', description: 'look around', toolFilter: 'sync' })
  })

  // Observed at the resolver, not on the request: what an alias resolves to
  // depends on the active provider, which an earlier file may have cached.
  test('a model param reaches the model resolution, for the log and the run', async () => {
    const resolve = track(spyOn(agentModel, 'getAgentModel'))
    await callAgent({ model: 'haiku' })
    expect(resolve.mock.calls.filter(c => c[2] === 'haiku').length).toBeGreaterThanOrEqual(2)
  })

  test('the worker pool is assembled from the MCP tools, not the parent\'s own', async () => {
    const parent = parentWith({ tools: [plainProbe(), stubTool({ name: 'ParentOnlyTool', result: 'x' })] })
    const { model } = await callAgent({}, { parent })
    expect(model.calls[0]!.toolNames).toContain(PROBE)
    expect(model.calls[0]!.toolNames).not.toContain('ParentOnlyTool')
  })
})

describe('required MCP servers', () => {
  const needsProbe: AgentDefinition = { ...HELPER, agentType: 'needs-probe', requiredMcpServers: ['probe'] }
  const needsTwo: AgentDefinition = { ...HELPER, agentType: 'needs-two', requiredMcpServers: ['probe', 'Github'] }
  const agents = [GENERAL_PURPOSE_AGENT, needsProbe, needsTwo]

  test('a server with tools satisfies the requirement', async () => {
    const { data } = await callAgent({ subagent_type: 'needs-probe' }, { parent: parentWith({ agents }) })
    expect(data.status).toBe('completed')
  })

  test('a missing one is refused, naming what is missing and what has tools', async () => {
    await expect(callAgent({ subagent_type: 'needs-two' }, { parent: parentWith({ agents }) })).rejects.toThrow(
      "Agent 'needs-two' requires MCP servers matching: Github. MCP servers with tools: probe. Use /mcp to configure and authenticate the required MCP servers.",
    )
  })

  test('with no MCP tools at all the message says none', async () => {
    await expect(
      callAgent({ subagent_type: 'needs-probe' }, { parent: parentWith({ agents, mcpTools: [] }) }),
    ).rejects.toThrow('MCP servers with tools: none.')
  })

  function pendingParent(): ParentContext {
    const base = getDefaultAppState()
    return parentWith({
      agents,
      mcpTools: [],
      appState: { mcp: { ...base.mcp, tools: [], clients: [{ name: 'probe', type: 'pending' }] } } as never,
    })
  }

  test('a pending one is waited for until it connects', async () => {
    const parent = pendingParent()
    let polls = 0
    track(spyOn(sleepModule, 'sleep').mockImplementation(async () => {
      polls++
      parent.setAppState(s => ({ ...s, mcp: { ...s.mcp, clients: [{ name: 'probe', type: 'connected' }] as never, tools: [plainProbe()] } }))
    }))
    const { data } = await callAgent({ subagent_type: 'needs-probe' }, { parent })
    expect(polls).toBe(1)
    expect(data.status).toBe('completed')
  })

  test('the wait ends early when a required one fails, even with another still pending', async () => {
    const base = getDefaultAppState()
    const parent = parentWith({
      agents,
      mcpTools: [],
      appState: {
        mcp: { ...base.mcp, tools: [], clients: [{ name: 'probe', type: 'pending' }, { name: 'github', type: 'pending' }] },
      } as never,
    })
    let polls = 0
    track(spyOn(sleepModule, 'sleep').mockImplementation(async () => {
      polls++
      const github = polls === 1 ? 'pending' : 'failed'
      parent.setAppState(s => ({
        ...s,
        mcp: { ...s.mcp, clients: [{ name: 'probe', type: 'failed' }, { name: 'github', type: github }] as never },
      }))
    }))
    await expect(callAgent({ subagent_type: 'needs-two' }, { parent })).rejects.toThrow(
      "Agent 'needs-two' requires MCP servers matching: probe, Github.",
    )
    expect(polls).toBe(1)
  })

  test('a still-pending one keeps the wait going', async () => {
    const parent = pendingParent()
    let polls = 0
    track(spyOn(sleepModule, 'sleep').mockImplementation(async () => {
      polls++
      if (polls === 2) parent.setAppState(s => ({ ...s, mcp: { ...s.mcp, clients: [], tools: [plainProbe()] } }))
    }))
    await callAgent({ subagent_type: 'needs-probe' }, { parent })
    expect(polls).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Agent teams
// ---------------------------------------------------------------------------

function asInProcessTeammate<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTeammateContext(
    createTeammateContext({
      agentId: 'mate@crew',
      agentName: 'mate',
      teamName: 'crew',
      planModeRequired: false,
      parentSessionId: 'lead-session',
      abortController: new AbortController(),
    }),
    fn,
  )
}

describe('agent teams', () => {
  test('team_name without the teams feature is refused', async () => {
    await expect(callAgent({ team_name: 'crew' })).rejects.toThrow('Agent Teams is not yet available on your plan.')
  })

  describe('with teams on', () => {
    beforeEach(() => {
      process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
    })

    test('a name in a team spawns a teammate, coloured by its agent type', async () => {
      const colored: AgentDefinition = { ...HELPER, agentType: 'reviewer', color: 'cyan', model: 'sonnet' }
      const spawn = track(spyOn(spawnMultiAgent, 'spawnTeammate').mockResolvedValue({
        data: {
          teammate_id: 'mate-1@crew',
          agent_id: 'mate-1@crew',
          name: 'mate-1',
          team_name: 'crew',
          tmux_session_name: 's',
          tmux_window_name: 'w',
          tmux_pane_id: '%1',
        },
      }))
      const { data } = await callAgent(
        { name: 'mate-1', team_name: 'crew', subagent_type: 'reviewer', mode: 'plan' },
        { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, colored] }) },
      )
      expect(spawn.mock.calls[0]![0]).toEqual({
        name: 'mate-1',
        prompt: 'do the thing',
        description: 'look around',
        team_name: 'crew',
        use_splitpane: true,
        plan_mode_required: true,
        model: 'sonnet',
        agent_type: 'reviewer',
      })
      expect(data).toMatchObject({ status: 'teammate_spawned', prompt: 'do the thing', teammate_id: 'mate-1@crew', name: 'mate-1' })
      expect(getAgentColor('reviewer')).toBe('cyan_FOR_SUBAGENTS_ONLY')
    })

    test("the team comes from the session's team context when the call names none", async () => {
      const spawn = track(spyOn(spawnMultiAgent, 'spawnTeammate').mockResolvedValue({ data: { name: 'm' } } as never))
      const parent = parentWith({ appState: { teamContext: { teamName: 'ambient' } } as never })
      await callAgent({ name: 'm', model: 'haiku' }, { parent })
      expect(spawn.mock.calls[0]![0]).toMatchObject({ team_name: 'ambient', plan_mode_required: false, model: 'haiku', agent_type: undefined })
    })

    test('a teammate cannot spawn a teammate', async () => {
      await expect(asInProcessTeammate(() => callAgent({ name: 'nested', team_name: 'crew' }))).rejects.toThrow(
        'Teammates cannot spawn other teammates — the team roster is flat.',
      )
    })

    test('an in-process teammate cannot ask for a background agent', async () => {
      setIsInteractive(true)
      await expect(asInProcessTeammate(() => callAgent({ team_name: 'crew', run_in_background: true }))).rejects.toThrow(
        'In-process teammates cannot spawn background agents. Use run_in_background=false for synchronous subagents.',
      )
    })

    test('nor pick an agent defined to run in the background', async () => {
      const bg: AgentDefinition = { ...HELPER, agentType: 'always-bg', background: true }
      await expect(
        asInProcessTeammate(() =>
          callAgent({ team_name: 'crew', subagent_type: 'always-bg' }, { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, bg] }) }),
        ),
      ).rejects.toThrow("In-process teammates cannot spawn background agents. Agent 'always-bg' has background: true in its definition.")
    })
  })
})

// ---------------------------------------------------------------------------
// The fork path
// ---------------------------------------------------------------------------

describe('a fork', () => {
  beforeEach(() => {
    track(spyOn(forkSubagent, 'isForkSubagentEnabled').mockReturnValue(true))
  })

  const RENDERED = systemPromptType.asSystemPrompt(['PARENT RENDERED PROMPT'])

  function forkParent(overrides: Partial<ToolUseContext> = {}): ParentContext {
    return parentWith({
      tools: [plainProbe(), stubTool({ name: 'ParentOnlyTool', result: 'x' })],
      overrides: { renderedSystemPrompt: RENDERED, ...overrides } as never,
    })
  }

  test("omitting subagent_type forks: the parent's prompt, its exact tools, its turn and a directive", async () => {
    const parent = forkParent({ messages: [createUserMessage({ content: 'EARLIER PARENT TURN' })] })
    const { data, model, assistant } = await callAgent({}, { parent })
    expect(data.agentType).toBe(forkSubagent.FORK_AGENT.agentType)
    expect(model.calls[0]!.systemPrompt[0]).toBe('PARENT RENDERED PROMPT')
    expect(model.calls[0]!.toolNames).toEqual([PROBE, 'ParentOnlyTool'])
    expect(model.calls[0]!.querySource).toBe(getQuerySourceForAgent(forkSubagent.FORK_AGENT.agentType, true))
    const sent = model.requests[0]!.messages.map(textOf).join('\n')
    expect(sent).toContain('EARLIER PARENT TURN')
    expect(sent).toContain('toolu_agent_1')
    expect(sent).toContain('do the thing')
    expect(model.requests[0]!.messages.some(m => m.type === 'assistant' && m.message.id === assistant!.message.id)).toBe(true)
  })

  test('ignores readOnly, effort and model', async () => {
    const resolve = track(spyOn(agentModel, 'getAgentModel'))
    const { data } = await callAgent({ readOnly: true, effort: 'low', model: 'haiku' }, { parent: forkParent() })
    expect(resolve).toHaveBeenCalled()
    expect(resolve.mock.calls.some(c => c[2] === 'haiku')).toBe(false)
    const meta = await waitFor('metadata', () => readAgentMetadata(data.agentId as never).then(m => m ?? undefined))
    expect(meta.readOnly).toBeUndefined()
    expect(meta.effort).toBeUndefined()
  })

  test("without a rendered prompt it rebuilds the parent's from its main-thread agent and options", async () => {
    const custom = { ...EXPLORE_AGENT, agentType: 'main-thread-agent' }
    const defaults = track(spyOn(prompts, 'getSystemPrompt').mockResolvedValue(['DEFAULT PARENT PROMPT'] as never))
    const effective = track(spyOn(effectiveSystemPrompt, 'buildEffectiveSystemPrompt').mockReturnValue(
      systemPromptType.asSystemPrompt(['REBUILT PARENT PROMPT']),
    ))
    const parent = parentWith({
      appState: { agent: 'main-thread-agent', agentDefinitions: { activeAgents: [GENERAL_PURPOSE_AGENT, custom], allAgents: [] } } as never,
    })
    ;(parent.options as Record<string, unknown>).customSystemPrompt = 'CUSTOM'
    ;(parent.options as Record<string, unknown>).appendSystemPrompt = 'APPENDED'
    const { model } = await callAgent({}, { parent })
    expect(defaults.mock.calls[0]!.slice(0, 2)).toEqual([parent.options.tools, parent.options.mainLoopModel])
    const args = effective.mock.calls[0]![0] as Record<string, unknown>
    expect(args.mainThreadAgentDefinition).toBe(custom)
    expect(args.defaultSystemPrompt).toEqual(['DEFAULT PARENT PROMPT'])
    expect(args.customSystemPrompt).toBe('CUSTOM')
    expect(args.appendSystemPrompt).toBe('APPENDED')
    expect(model.calls[0]!.systemPrompt[0]).toBe('REBUILT PARENT PROMPT')
  })

  test('with no main-thread agent the rebuild gets none', async () => {
    track(spyOn(prompts, 'getSystemPrompt').mockResolvedValue(['DEFAULT'] as never))
    const effective = track(spyOn(effectiveSystemPrompt, 'buildEffectiveSystemPrompt').mockReturnValue(
      systemPromptType.asSystemPrompt(['REBUILT']),
    ))
    await callAgent({})
    expect((effective.mock.calls[0]![0] as Record<string, unknown>).mainThreadAgentDefinition).toBeUndefined()
  })

  test('without the parent turn (a programmatic caller) the call runs Code instead', async () => {
    const { data } = await callAgent({}, { parent: forkParent(), assistant: null, noProgress: true })
    expect(data.agentType).toBe('Code')
  })

  test('an explicit subagent_type still wins', async () => {
    const { data } = await callAgent({ subagent_type: 'Explore' }, { parent: forkParent() })
    expect(data.agentType).toBe('Explore')
  })

  test('a fork child cannot fork, by its query source', async () => {
    const parent = forkParent()
    parent.options.querySource = `agent:builtin:${forkSubagent.FORK_AGENT.agentType}` as never
    await expect(callAgent({}, { parent })).rejects.toThrow('Fork is not available inside a forked worker.')
  })

  test('nor by the fork directive in its history', async () => {
    const directive = forkSubagent.buildForkedMessages('earlier directive', parentTurn())
    await expect(callAgent({}, { parent: forkParent({ messages: directive }) })).rejects.toThrow(
      'Fork is not available inside a forked worker.',
    )
  })

  test('a large parent is refused once, and the identical re-send forks', async () => {
    process.env.CLAUDIN_FORK_MAX_PARENT_TOKENS = '1'
    const parent = forkParent({ messages: [createUserMessage({ content: 'some parent history '.repeat(20) })] })
    await expect(callAgent({ prompt: 'fork me' }, { parent })).rejects.toThrow('Blocked: a fork would inherit')
    const { data } = await callAgent({ prompt: 'fork me' }, { parent })
    expect(data.agentType).toBe(forkSubagent.FORK_AGENT.agentType)
  })
})

// ---------------------------------------------------------------------------
// Worktree isolation and an explicit cwd
// ---------------------------------------------------------------------------

describe('worktree isolation', () => {
  type WorktreeInfo = Awaited<ReturnType<typeof worktree.createAgentWorktree>>

  async function fakeWorktree(info: Partial<WorktreeInfo> = {}) {
    const path = join(env.tmpRoot(), 'agent-worktree')
    await mkdir(path, { recursive: true })
    const create = track(spyOn(worktree, 'createAgentWorktree').mockResolvedValue({
      worktreePath: path,
      worktreeBranch: 'worktree-agent-x',
      headCommit: 'abc123',
      gitRoot: env.projectDir(),
      ...info,
    } as WorktreeInfo))
    const remove = track(spyOn(worktree, 'removeAgentWorktree').mockResolvedValue(true as never))
    return { path, create, remove }
  }

  function cwdSeen() {
    const seen: string[] = []
    return { seen, beforeRequest: () => void seen.push(getCwd()) }
  }

  test('an unchanged worktree runs the agent there and is removed after', async () => {
    const { path, create, remove } = await fakeWorktree()
    const changes = track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(false))
    const cwd = cwdSeen()
    const { data, model } = await callAgent({ isolation: 'worktree' }, { beforeRequest: cwd.beforeRequest })
    expect(create.mock.calls[0]![0]).toBe(`agent-${(data.agentId as string).slice(0, 8)}`)
    expect(cwd.seen).toEqual([path])
    expect(textOf(model.requests[0]!.messages.at(-1)!)).toContain(forkSubagent.buildAgentWorktreeNotice(path).slice(0, 60))
    expect(changes.mock.calls[0]).toEqual([path, 'abc123'])
    expect(remove.mock.calls[0]).toEqual([path, 'worktree-agent-x', env.projectDir()])
    expect(data.worktreePath).toBeUndefined()
    const meta = await waitFor('metadata without the worktree', async () => {
      const m = await readAgentMetadata(data.agentId as never)
      return m && !m.worktreePath && !m.toolFilter ? m : undefined
    })
    expect(meta).toEqual({ agentType: 'Code', description: 'look around' })
  })

  test('a worktree with changes is kept and reported', async () => {
    const { path, remove } = await fakeWorktree()
    track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(true))
    const { data } = await callAgent({ isolation: 'worktree' })
    expect(remove).not.toHaveBeenCalled()
    expect(data.worktreePath).toBe(path)
    expect(data.worktreeBranch).toBe('worktree-agent-x')
  })

  test('a hook-based worktree is always kept, unchecked', async () => {
    const { path } = await fakeWorktree({ hookBased: true, worktreeBranch: undefined })
    const changes = track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(false))
    const { data } = await callAgent({ isolation: 'worktree' })
    expect(changes).not.toHaveBeenCalled()
    expect(data.worktreePath).toBe(path)
    expect(data.worktreeBranch).toBeUndefined()
  })

  test('without a head commit it cannot be checked, so it is kept', async () => {
    const { path } = await fakeWorktree({ headCommit: undefined })
    const changes = track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(false))
    const { data } = await callAgent({ isolation: 'worktree' })
    expect(changes).not.toHaveBeenCalled()
    expect(data.worktreePath).toBe(path)
  })

  test("an agent defined with isolation gets one without asking", async () => {
    const isolated: AgentDefinition = { ...HELPER, agentType: 'isolated', isolation: 'worktree' }
    const { create } = await fakeWorktree()
    track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(false))
    await callAgent({ subagent_type: 'isolated' }, { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, isolated] }) })
    expect(create).toHaveBeenCalledTimes(1)
  })

  const NOT_A_REPO = 'Cannot create agent worktree: not in a git repository'

  test('outside a git repo an explicit isolation request fails', async () => {
    track(spyOn(worktree, 'createAgentWorktree').mockRejectedValue(new Error(NOT_A_REPO)))
    await expect(callAgent({ isolation: 'worktree' })).rejects.toThrow(NOT_A_REPO)
  })

  test("outside a git repo an agent's own isolation falls back to the cwd", async () => {
    const isolated: AgentDefinition = { ...HELPER, agentType: 'isolated', isolation: 'worktree' }
    track(spyOn(worktree, 'createAgentWorktree').mockRejectedValue(new Error(NOT_A_REPO)))
    const cwd = cwdSeen()
    const { data } = await callAgent(
      { subagent_type: 'isolated' },
      { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, isolated] }), beforeRequest: cwd.beforeRequest },
    )
    expect(data.status).toBe('completed')
    expect(cwd.seen).toEqual([env.projectDir()])
  })

  test('any other worktree failure fails the call', async () => {
    const isolated: AgentDefinition = { ...HELPER, agentType: 'isolated', isolation: 'worktree' }
    track(spyOn(worktree, 'createAgentWorktree').mockRejectedValue(new Error('disk full')))
    await expect(
      callAgent({ subagent_type: 'isolated' }, { parent: parentWith({ agents: [GENERAL_PURPOSE_AGENT, isolated] }) }),
    ).rejects.toThrow('disk full')
  })

  test('a fork in a worktree is told to translate the inherited paths', async () => {
    track(spyOn(forkSubagent, 'isForkSubagentEnabled').mockReturnValue(true))
    const { path } = await fakeWorktree()
    track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(false))
    const parent = parentWith({ overrides: { renderedSystemPrompt: systemPromptType.asSystemPrompt(['P']) } as never })
    const { model } = await callAgent({ isolation: 'worktree' }, { parent })
    const notice = forkSubagent.buildWorktreeNotice(env.projectDir(), path)
    expect(textOf(model.requests[0]!.messages.at(-1)!)).toContain(JSON.stringify(notice).slice(1, 60))
  })

  test('a background agent reports a kept worktree in its notification', async () => {
    setIsInteractive(true)
    const { path } = await fakeWorktree()
    track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(true))
    const cwd = cwdSeen()
    const { data } = await callAgent({ isolation: 'worktree', run_in_background: true }, { beforeRequest: cwd.beforeRequest })
    const notification = await notificationFor(data.agentId as string)
    expect(cwd.seen).toEqual([path])
    expect(notification).toContain(`<worktreePath>${path}</worktreePath>`)
    expect(notification).toContain('<worktreeBranch>worktree-agent-x</worktreeBranch>')
  })

  test('backgrounded mid-run, the continuation cleans the worktree up and reports it', async () => {
    setIsInteractive(true)
    const { path } = await fakeWorktree()
    track(spyOn(worktree, 'hasWorktreeChanges').mockResolvedValue(true))
    const parent = parentWith()
    const { data } = await callAgent({ isolation: 'worktree' }, {
      parent,
      beforeRequest: i => {
        if (i === 0) backgroundAgentTask(runningAgentTaskId(parent), parent.getAppState, parent.setAppState)
      },
    })
    expect(data.status).toBe('async_launched')
    const notification = await notificationFor(data.agentId as string)
    expect(notification).toContain(`<worktreePath>${path}</worktreePath>`)
  })
})

describe('an explicit cwd', () => {
  test('runs the agent there', async () => {
    const dir = join(env.tmpRoot(), 'elsewhere')
    await mkdir(dir, { recursive: true })
    const seen: string[] = []
    await callAgent({ cwd: dir }, { beforeRequest: () => void seen.push(getCwd()) })
    expect(seen).toEqual([dir])
  })
})

// ---------------------------------------------------------------------------
// The plan the child inherits
// ---------------------------------------------------------------------------

describe("the parent's plan slug", () => {
  function slugDuringRun() {
    const box: { slug?: string | null } = { slug: null }
    return {
      box,
      beforeRequest: (_i: number, args: { options: unknown }) => {
        box.slug = getAgentPlanSlug((args.options as { agentId: string }).agentId as never)
      },
    }
  }

  test("a nested call passes its caller's slug on", async () => {
    const parentAgent = 'a0000000000000003'
    setAgentPlanSlug(parentAgent as never, 'callers-plan')
    try {
      const probe = slugDuringRun()
      await callAgent({}, { parent: parentWith({ overrides: { agentId: parentAgent } as never }), beforeRequest: probe.beforeRequest })
      expect(probe.box.slug).toBe('callers-plan')
    } finally {
      clearAgentPlanSlug(parentAgent as never)
    }
  })

  test("the main thread passes its active plan's slug", async () => {
    setPlanSlug(getSessionId(), 'main-plan')
    try {
      const file = getPlanFilePath()
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '# the plan')
      const probe = slugDuringRun()
      await callAgent({}, { beforeRequest: probe.beforeRequest })
      expect(probe.box.slug).toBe('main-plan')
    } finally {
      clearPlanSlug()
    }
  })

  // runAgent re-resolves the main thread's plan on its own, so an ordinary
  // child gets the slug above either way; a fork skips that fallback and has
  // only what call() hands it.
  test("a fork from the main thread carries the active plan's slug", async () => {
    track(spyOn(forkSubagent, 'isForkSubagentEnabled').mockReturnValue(true))
    setPlanSlug(getSessionId(), 'main-plan')
    try {
      const file = getPlanFilePath()
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '# the plan')
      const probe = slugDuringRun()
      const parent = parentWith({ overrides: { renderedSystemPrompt: systemPromptType.asSystemPrompt(['P']) } as never })
      await callAgent({}, { parent, beforeRequest: probe.beforeRequest })
      expect(probe.box.slug).toBe('main-plan')
    } finally {
      clearPlanSlug()
    }
  })

  test('with no plan there is no slug', async () => {
    const probe = slugDuringRun()
    await callAgent({}, { beforeRequest: probe.beforeRequest })
    expect(probe.box.slug).toBeUndefined()
  })
})
