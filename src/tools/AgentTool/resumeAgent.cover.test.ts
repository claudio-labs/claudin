/**
 * Characterization of resumeAgentBackground, driven for real: the transcript
 * and metadata a first run left on disk, the scripted model the loop
 * harness spies in, and the real async lifecycle up to its task
 * notification. What the resumed runAgent itself does at start-up (dossier,
 * skill preloads, plan brief, what it records) is not pinned here.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { promises } from 'fs'
import { mkdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod/v4'

// AgentTool first: agentToolUtils <-> AgentTool form an init cycle (see
// agentToolUtils.test.ts).
import 'src/tools/AgentTool/AgentTool.js'
import { resumeAgentBackground } from 'src/tools/AgentTool/resumeAgent.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import { EXPLORE_AGENT } from 'src/tools/AgentTool/built-in/exploreAgent.js'
import { FORK_AGENT } from 'src/tools/AgentTool/forkSubagent.js'
import {
  installScriptedModel,
  makeParentContext,
  type ParentContext,
  PROBE,
  plainProbe,
  useRunAgentHarness,
  type ModelStep,
} from 'src/tools/AgentTool/__testutils__/runAgentHarness.js'
import { stubTool } from 'src/agent/cache/__testutils__/loopHarness.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { getCommandQueueSnapshot } from 'src/agent/messageQueueManager.js'
import { clearAgentPlanSlug, getAgentPlanSlug, setAgentPlanSlug } from 'src/agent/planDossier.js'
import * as prompts from 'src/agent/prompts/prompts.js'
import { getQuerySourceForAgent } from 'src/agent/promptCategory.js'
import * as systemPrompt from 'src/agent/systemPrompt.js'
import { asSystemPrompt } from 'src/agent/systemPromptType.js'
import { cleanupTaskOutput, getTaskOutputPath } from 'src/agent/tasks/diskOutput.js'
import type { AgentMetadata } from 'src/sessions/indexing/agents.js'
import {
  flushSessionStorage,
  readAgentMetadata,
  recordSidechainTranscript,
  writeAgentMetadata,
} from 'src/sessions/sessionStorage.js'
import { createAgentId } from 'src/shared/data/uuid.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { Message } from 'src/shared/types/message.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { buildTool, type Tool, type ToolUseContext, type Tools } from 'src/tools/Tool.js'

const env = useRunAgentHarness()

const spies: Array<{ mockRestore: () => void }> = []
const outputs: string[] = []
afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const id of outputs.splice(0)) await cleanupTaskOutput(id)
})

// ---------------------------------------------------------------------------
// Seeding a first run on disk, and waiting for the resumed one
// ---------------------------------------------------------------------------

async function seedAgent(messages: Message[], meta: AgentMetadata | null): Promise<AgentId> {
  const agentId = createAgentId()
  await recordSidechainTranscript(messages, agentId, null)
  if (meta) await writeAgentMetadata(agentId, meta)
  await flushSessionStorage()
  return agentId
}

const FIRST_RUN = () => [
  createUserMessage({ content: 'ORIGINAL TASK' }),
  createAssistantMessage({ content: 'ORIGINAL ANSWER' }),
]

/** A parent whose MCP tools carry the probe: a non-fork resume assembles its own pool. */
function resumingParent(opts: { mcpTools?: Tool[]; overrides?: Partial<ToolUseContext>; appState?: Record<string, unknown> } = {}) {
  const base = getDefaultAppState()
  const parentTools = [plainProbe(), stubTool({ name: 'ParentOnlyTool', result: 'x' })] as Tools
  return makeParentContext(parentTools, {
    appState: {
      ...base,
      ...opts.appState,
      mcp: { ...base.mcp, tools: opts.mcpTools ?? [plainProbe()] },
    } as never,
    agents: [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT],
    overrides: opts.overrides,
  })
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

async function resume(opts: {
  agentId: AgentId
  parent?: ParentContext
  script?: readonly ModelStep[]
  prompt?: string
  beforeRequest?: (index: number) => void | readonly unknown[]
}) {
  const parent = opts.parent ?? resumingParent()
  const model = installScriptedModel(opts.script ?? [{ text: 'RESUMED DONE' }], [plainProbe()] as Tools, opts.beforeRequest)
  outputs.push(opts.agentId)
  const result = await resumeAgentBackground({
    agentId: opts.agentId,
    prompt: opts.prompt ?? 'FOLLOW-UP',
    toolUseContext: parent,
    canUseTool: (async (_t: unknown, input: unknown) => ({ behavior: 'allow', updatedInput: input })) as never,
  })
  const notification = await notificationFor(opts.agentId)
  await flushSessionStorage()
  return { result, model, notification, parent }
}

function textOf(m: Message): string {
  return JSON.stringify(m.type === 'user' || m.type === 'assistant' ? m.message.content : m)
}

// ---------------------------------------------------------------------------

describe('resumeAgentBackground', () => {
  test('without a transcript it refuses, naming the agent', async () => {
    installScriptedModel([{ text: 'x' }], [plainProbe()] as Tools)
    const agentId = createAgentId()
    await expect(
      resumeAgentBackground({
        agentId,
        prompt: 'x',
        toolUseContext: resumingParent(),
        canUseTool: (async () => ({ behavior: 'allow' })) as never,
      }),
    ).rejects.toThrow(`No transcript found for agent ID: ${agentId}`)
  })

  test('continues the agent in the background: earlier history first, the new prompt last', async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code', description: 'look around' })
    const { result, model, notification, parent } = await resume({ agentId })
    expect(result).toEqual({ agentId, description: 'look around', outputFile: getTaskOutputPath(agentId) })
    const sent = model.requests[0]!.messages.map(textOf).join('\n')
    expect(sent.indexOf('ORIGINAL TASK')).toBeLessThan(sent.indexOf('ORIGINAL ANSWER'))
    expect(textOf(model.requests[0]!.messages.at(-1)!)).toContain('FOLLOW-UP')
    expect(notification).toContain('Agent "look around" completed')
    expect(notification).toContain('RESUMED DONE')
    const task = parent.store.get().tasks[agentId] as unknown as Record<string, unknown>
    expect(task.status).toBe('completed')
    expect(task.prompt).toBe('FOLLOW-UP')
    expect(task.description).toBe('look around')
  })

  test('runs as the agent it was, in that agent context, with its query source', async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Explore' })
    const { model, parent } = await resume({ agentId })
    expect(model.calls[0]!.agentId).toBe(agentId)
    expect(model.calls[0]!.querySource).toBe(getQuerySourceForAgent('Explore', true))
    expect((parent.store.get().tasks[agentId] as unknown as { agentType: string }).agentType).toBe('Explore')
  })

  test('no metadata: resumes as Code, described as (resumed)', async () => {
    const agentId = await seedAgent(FIRST_RUN(), null)
    const { result, notification, model } = await resume({ agentId })
    expect(result.description).toBe('(resumed)')
    expect(notification).toContain('Agent "(resumed)" completed')
    expect(model.calls[0]!.querySource).toBe(getQuerySourceForAgent('Code', true))
  })

  test('the task hangs under whoever resumed it, with its tool use id', async () => {
    const parentAgent = createAgentId()
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code' })
    const parent = resumingParent({ overrides: { agentId: parentAgent, toolUseId: 'toolu_send_1' } as never })
    const { notification } = await resume({ agentId, parent })
    const task = parent.store.get().tasks[agentId] as unknown as Record<string, unknown>
    expect(task.parentAgentId).toBe(parentAgent)
    expect(notification).toContain('toolu_send_1')
  })

  test('drops unanswered tool calls, thinking-only and whitespace-only turns from the history', async () => {
    const thinkingOnly = createAssistantMessage({
      content: [{ type: 'thinking', thinking: 'ORPHAN THOUGHT', signature: 'sig' }] as never,
    })
    const whitespace = createAssistantMessage({ content: '   \n  ' })
    const dangling = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'toolu_dangling', name: PROBE, input: {} }] as never,
    })
    const agentId = await seedAgent(
      [createUserMessage({ content: 'ORIGINAL TASK' }), createAssistantMessage({ content: 'KEPT' }), thinkingOnly, whitespace, dangling],
      { agentType: 'Code' },
    )
    const { model } = await resume({ agentId })
    const uuids = model.requests[0]!.messages.map(m => m.uuid)
    const sent = model.requests[0]!.messages.map(textOf).join('\n')
    expect(sent).toContain('KEPT')
    expect(sent).not.toContain('toolu_dangling')
    expect(sent).not.toContain('ORPHAN THOUGHT')
    expect(uuids).not.toContain(whitespace.uuid)
  })

  test("re-persists the launch's description, readOnly, effort and tool filter", async () => {
    const meta: AgentMetadata = { agentType: 'Code', description: 'd', readOnly: true, effort: 'low', toolFilter: 'sync' }
    const agentId = await seedAgent(FIRST_RUN(), meta)
    await resume({ agentId })
    expect(await readAgentMetadata(agentId)).toEqual(meta)
  })

  test('metadata from before the tool filter was recorded resumes with the background one', async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code' })
    await resume({ agentId })
    expect(await metadataOnce(agentId, meta => meta?.toolFilter !== undefined)).toEqual({ agentType: 'Code', toolFilter: 'async' })
  })

  test("a non-fork resume assembles its own pool: MCP tools in, the parent's own tools out", async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code' })
    const { model } = await resume({ agentId })
    expect(model.calls[0]!.toolNames).toContain(PROBE)
    expect(model.calls[0]!.toolNames).toContain(FILE_READ_TOOL_NAME)
    expect(model.calls[0]!.toolNames).not.toContain('ParentOnlyTool')
  })

  test("a nested resume passes its caller's plan slug on", async () => {
    const parentAgent = createAgentId()
    setAgentPlanSlug(parentAgent, 'callers-plan')
    try {
      const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code' })
      let during: string | undefined
      await resume({
        agentId,
        parent: resumingParent({ overrides: { agentId: parentAgent } as never }),
        beforeRequest: () => {
          during = getAgentPlanSlug(agentId)
        },
      })
      expect(during).toBe('callers-plan')
    } finally {
      clearAgentPlanSlug(parentAgent)
    }
  })

  test('a top-level resume with no plan passes no slug', async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code' })
    let during: string | undefined = 'unset'
    await resume({
      agentId,
      beforeRequest: () => {
        during = getAgentPlanSlug(agentId)
      },
    })
    expect(during).toBeUndefined()
  })

  test('an abort of the task stops the run and notifies it as stopped', async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code', description: 'stoppable' })
    const parent = resumingParent()
    const { notification } = await resume({
      agentId,
      parent,
      beforeRequest: () => {
        const task = parent.store.get().tasks[agentId] as unknown as { abortController: AbortController }
        task.abortController.abort()
      },
    })
    expect(notification).toContain('Agent "stoppable" was stopped')
    expect((parent.store.get().tasks[agentId] as unknown as { status: string }).status).toBe('killed')
  })
})

// ---------------------------------------------------------------------------
// The worktree
// ---------------------------------------------------------------------------

function cwdRecorder() {
  const seen: string[] = []
  return { seen, beforeRequest: () => void seen.push(getCwd()) }
}

/** A tool that records what the agent's context held when it ran. */
function readStateTool(seen: string[][]): Tool {
  return buildTool({
    name: 'mcp__probe__state',
    inputSchema: z.object({}).passthrough(),
    maxResultSizeChars: 10_000,
    async description() {
      return 'state (stub)'
    },
    async prompt() {
      return 'state (stub)'
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => true,
    mapToolResultToToolResultBlockParam(data: unknown, toolUseId: string) {
      return { type: 'tool_result' as const, tool_use_id: toolUseId, content: data as never }
    },
    renderToolUseMessage: () => null,
    async call(_input: unknown, context: ToolUseContext) {
      seen.push([...context.readFileState.keys()])
      return { data: 'ok' }
    },
  } as never) as unknown as Tool
}

/** A first run that wrote notes.txt with a relative path. */
function wroteNotes(): Message[] {
  return [
    createUserMessage({ content: 'ORIGINAL TASK' }),
    createAssistantMessage({
      content: [{ type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: 'notes.txt', content: 'hello' } }] as never,
    }),
    createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'toolu_write', content: 'File created successfully' }] as never,
    }),
    createAssistantMessage({ content: 'wrote it' }),
  ]
}

// runAgent writes the metadata without waiting for it, so the run can end
// first: read right after it, 8 of 40 runs saw what was there before.
async function metadataOnce(
  agentId: Parameters<typeof readAgentMetadata>[0],
  done: (meta: Awaited<ReturnType<typeof readAgentMetadata>>) => boolean,
): ReturnType<typeof readAgentMetadata> {
  const deadline = Date.now() + 2000
  let meta = await readAgentMetadata(agentId)
  while (!done(meta) && Date.now() < deadline) {
    await Bun.sleep(5)
    meta = await readAgentMetadata(agentId)
  }
  return meta
}

describe('a resumed worktree', () => {
  async function makeWorktree(): Promise<string> {
    const dir = join(env.tmpRoot(), 'worktree')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'notes.txt'), 'hello')
    const old = new Date('2026-01-01T00:00:00Z')
    await utimes(dir, old, old)
    await utimes(join(dir, 'notes.txt'), old, old)
    return dir
  }

  test('runs there, is touched so cleanup keeps it, and is reported and re-persisted', async () => {
    const worktree = await makeWorktree()
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code', worktreePath: worktree })
    const cwd = cwdRecorder()
    // Watched at the call: the run writes into the worktree too, which bumps
    // its mtime whether or not the resume touched it.
    const touched = spyOn(promises, 'utimes')
    spies.push(touched)
    const { notification } = await resume({ agentId, beforeRequest: cwd.beforeRequest })
    expect(cwd.seen).toEqual([worktree])
    expect(touched.mock.calls.some(call => call[0] === worktree)).toBe(true)
    expect(notification).toContain(`<worktreePath>${worktree}</worktreePath>`)
    expect((await readAgentMetadata(agentId))?.worktreePath).toBe(worktree)
  })

  test("what the agent wrote is rebuilt as read, against the worktree's paths", async () => {
    const worktree = await makeWorktree()
    const agentId = await seedAgent(wroteNotes(), { agentType: 'Code', worktreePath: worktree })
    const seen: string[][] = []
    await resume({
      agentId,
      parent: resumingParent({ mcpTools: [plainProbe(), readStateTool(seen)] }),
      script: [{ tools: [{ name: 'mcp__probe__state', input: {} }] }, { text: 'done' }],
    })
    expect(seen).toEqual([[join(worktree, 'notes.txt')]])
  })

  test('without a worktree they resolve against the cwd', async () => {
    await writeFile(join(env.projectDir(), 'notes.txt'), 'hello')
    const old = new Date('2026-01-01T00:00:00Z')
    await utimes(join(env.projectDir(), 'notes.txt'), old, old)
    const agentId = await seedAgent(wroteNotes(), { agentType: 'Code' })
    const seen: string[][] = []
    await resume({
      agentId,
      parent: resumingParent({ mcpTools: [plainProbe(), readStateTool(seen)] }),
      script: [{ tools: [{ name: 'mcp__probe__state', input: {} }] }, { text: 'done' }],
    })
    expect(seen).toEqual([[join(env.projectDir(), 'notes.txt')]])
  })

  test('a worktree removed since falls back to the parent cwd and is dropped from the metadata', async () => {
    const gone = join(env.tmpRoot(), 'gone-worktree')
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code', worktreePath: gone })
    const cwd = cwdRecorder()
    const { notification } = await resume({ agentId, beforeRequest: cwd.beforeRequest })
    expect(cwd.seen).toEqual([env.projectDir()])
    expect(notification).not.toContain('worktreePath')
    expect((await metadataOnce(agentId, meta => meta?.worktreePath === undefined))?.worktreePath).toBeUndefined()
  })

  test('a file where the worktree was is no worktree either', async () => {
    const file = join(env.tmpRoot(), 'not-a-dir')
    await writeFile(file, 'x')
    const agentId = await seedAgent(FIRST_RUN(), { agentType: 'Code', worktreePath: file })
    const cwd = cwdRecorder()
    await resume({ agentId, beforeRequest: cwd.beforeRequest })
    expect(cwd.seen).toEqual([env.projectDir()])
  })
})

// ---------------------------------------------------------------------------
// A resumed fork
// ---------------------------------------------------------------------------

describe('a resumed fork', () => {
  test("re-sends the parent's rendered system prompt and the parent's exact tools", async () => {
    const agentId = await seedAgent(FIRST_RUN(), { agentType: FORK_AGENT.agentType })
    const parent = resumingParent({ overrides: { renderedSystemPrompt: asSystemPrompt(['PARENT RENDERED PROMPT']) } as never })
    const { model } = await resume({ agentId, parent })
    expect(model.calls[0]!.systemPrompt[0]).toBe('PARENT RENDERED PROMPT')
    expect(model.calls[0]!.toolNames).toEqual([PROBE, 'ParentOnlyTool'])
    expect(model.calls[0]!.querySource).toBe(getQuerySourceForAgent(FORK_AGENT.agentType, true))
  })

  test("without one, rebuilds the parent's prompt from its main-thread agent and options", async () => {
    const custom = { ...EXPLORE_AGENT, agentType: 'main-thread-agent' }
    const defaults = spyOn(prompts, 'getSystemPrompt').mockResolvedValue(['DEFAULT PARENT PROMPT'] as never)
    const effective = spyOn(systemPrompt, 'buildEffectiveSystemPrompt').mockReturnValue(
      asSystemPrompt(['REBUILT PARENT PROMPT']),
    )
    spies.push(defaults, effective)
    const agentId = await seedAgent(FIRST_RUN(), { agentType: FORK_AGENT.agentType })
    const parent = resumingParent({
      appState: {
        agent: 'main-thread-agent',
        agentDefinitions: { activeAgents: [GENERAL_PURPOSE_AGENT, custom], allAgents: [] },
      },
    })
    ;(parent.options as Record<string, unknown>).customSystemPrompt = 'CUSTOM'
    ;(parent.options as Record<string, unknown>).appendSystemPrompt = 'APPENDED'
    const { model } = await resume({ agentId, parent })
    expect(defaults.mock.calls[0]!.slice(0, 2)).toEqual([parent.options.tools, parent.options.mainLoopModel])
    const args = effective.mock.calls[0]![0] as Record<string, unknown>
    expect(args.mainThreadAgentDefinition).toBe(custom)
    expect(args.defaultSystemPrompt).toEqual(['DEFAULT PARENT PROMPT'])
    expect(args.customSystemPrompt).toBe('CUSTOM')
    expect(args.appendSystemPrompt).toBe('APPENDED')
    expect(model.calls[0]!.systemPrompt[0]).toBe('REBUILT PARENT PROMPT')
  })

  test('with no main-thread agent the rebuild gets none', async () => {
    spies.push(spyOn(prompts, 'getSystemPrompt').mockResolvedValue(['DEFAULT PARENT PROMPT'] as never))
    const effective = spyOn(systemPrompt, 'buildEffectiveSystemPrompt').mockReturnValue(asSystemPrompt(['REBUILT']))
    spies.push(effective)
    const agentId = await seedAgent(FIRST_RUN(), { agentType: FORK_AGENT.agentType })
    await resume({ agentId })
    expect((effective.mock.calls[0]![0] as Record<string, unknown>).mainThreadAgentDefinition).toBeUndefined()
  })

  test('a prompt that cannot be rebuilt refuses the resume before any task starts', async () => {
    spies.push(spyOn(prompts, 'getSystemPrompt').mockResolvedValue(['DEFAULT'] as never))
    spies.push(spyOn(systemPrompt, 'buildEffectiveSystemPrompt').mockReturnValue(undefined as never))
    installScriptedModel([{ text: 'x' }], [plainProbe()] as Tools)
    const agentId = await seedAgent(FIRST_RUN(), { agentType: FORK_AGENT.agentType })
    outputs.push(agentId)
    const parent = resumingParent()
    await expect(
      resumeAgentBackground({
        agentId,
        prompt: 'x',
        toolUseContext: parent,
        canUseTool: (async () => ({ behavior: 'allow' })) as never,
      }),
    ).rejects.toThrow('Cannot resume fork agent: unable to reconstruct parent system prompt')
    expect(parent.store.get().tasks[agentId]).toBeUndefined()
  })
})
