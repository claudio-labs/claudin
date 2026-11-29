/**
 * Drives the REAL runAgent (and through it the real query loop, tool
 * execution, sidechain persistence and getAgentTranscript) with a scripted
 * model. Only the model is fake: productionDeps() reads
 * queryModelWithStreaming from the claude shim, which is spied with the loop
 * harness's scriptedModel.
 *
 * Call `useRunAgentHarness()` at the top level of a test file: it registers
 * the isolation hooks in THAT file's scope (temp config and project dirs, the
 * cwd slots, persistence on, the `retain` cache profile, the memos that key
 * on them) and puts every one of them back afterwards.
 */
import { afterAll, afterEach, beforeEach, spyOn } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as claudeShim from 'src/providers/shims/claude.js'
import { runAgent } from 'src/tools/AgentTool/runAgent.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { getQuerySourceForAgent } from 'src/agent/promptCategory.js'
import { runWithAgentContext } from 'src/agent/coordinator/agentContext.js'
import {
  type CapturedRequest,
  type ModelStep,
  MODEL,
  scriptedModel,
  stubTool,
} from 'src/agent/cache/__testutils__/loopHarness.js'
import {
  createUserMessage,
  filterOrphanedThinkingOnlyMessages,
  filterUnresolvedToolUses,
  filterWhitespaceOnlyAssistantMessages,
} from 'src/agent/messages/messages.js'
import { clearRevalidateCache } from 'src/agent/planDossier.js'
import { getPlansDirectory } from 'src/agent/plans/plans.js'
import { _resetCacheProfileForTesting } from 'src/agent/cache/cacheProfile.js'
import { _resetAllClippedIdsForTesting } from 'src/agent/compact/stableStubState/clippedIdRegistry.js'
import type { CacheSafeParams } from 'src/agent/coordinator/forkedAgent.js'
import { resetCommandQueue } from 'src/agent/messageQueueManager.js'
import {
  flushSessionStorage,
  getAgentTranscript,
  getAgentTranscriptPath,
  getProjectDir,
  resetProjectFlushStateForTesting,
  resetProjectForTesting,
} from 'src/sessions/sessionStorage.js'
import {
  resetStateForTests,
  setCwdState,
  setOriginalCwd,
  setProjectRoot,
} from 'src/platform/bootstrap/state.js'
import { resetGlobalConfigForTests } from 'src/platform/config/config.js'
import { createAgentId } from 'src/shared/data/uuid.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { Message } from 'src/shared/types/message.js'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import type { Tool, ToolUseContext, Tools } from 'src/tools/Tool.js'

export { MODEL, type ModelStep } from 'src/agent/cache/__testutils__/loopHarness.js'

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

type Memoized = { cache: { clear: () => void } }

function clearPathMemos(): void {
  ;(getProjectDir as unknown as Memoized).cache.clear()
  ;(getPlansDirectory as unknown as Memoized).cache.clear()
}

const ENV_KEYS = [
  'CLAUDIN_CONFIG_DIR',
  'CLAUDIN_CACHE_PROFILE',
  'NODE_ENV',
  'TEST_ENABLE_SESSION_PERSISTENCE',
] as const

export type HarnessEnv = {
  /** The temp project root every run of this test sees as its cwd. */
  projectDir: () => string
  /** The temp directory holding the project and the config dir. */
  tmpRoot: () => string
}

let activeModelSpy: { mockRestore: () => void } | undefined

function restoreModelSpy(): void {
  activeModelSpy?.mockRestore()
  activeModelSpy = undefined
}

/**
 * Registers the isolation hooks in the calling file's scope. Each test gets a
 * fresh temp project and config dir; every global is put back after it.
 */
export function useRunAgentHarness(): HarnessEnv {
  const originalCwd = process.cwd()
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  let tmpRoot = ''
  let projectDir = ''

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'run-agent-harness-'))
    projectDir = join(tmpRoot, 'proj')
    await mkdir(projectDir, { recursive: true })
    process.env.NODE_ENV = 'test'
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    // CLAUDE_CONFIG_DIR is not read: the config dir is CLAUDIN_CONFIG_DIR.
    process.env.CLAUDIN_CONFIG_DIR = join(tmpRoot, 'config')
    // The profile every Anthropic first-party user runs. With no provider the
    // test process resolves `aggressive`, whose history redactions strip old
    // thinking once a new user prompt arrives.
    process.env.CLAUDIN_CACHE_PROFILE = 'retain'
    _resetCacheProfileForTesting()
    resetGlobalConfigForTests()
    resetStateForTests()
    resetProjectForTesting()
    resetProjectFlushStateForTesting()
    setOriginalCwd(projectDir)
    setProjectRoot(projectDir)
    setCwdState(projectDir)
    clearPathMemos()
    clearRevalidateCache()
    _resetAllClippedIdsForTesting()
    resetCommandQueue()
  })

  afterEach(async () => {
    restoreModelSpy()
    await flushSessionStorage()
    resetProjectForTesting()
    resetProjectFlushStateForTesting()
    _resetAllClippedIdsForTesting()
    resetCommandQueue()
    // Restore the cwd slots BEFORE deleting the dir they point at.
    setOriginalCwd(originalCwd)
    setProjectRoot(originalCwd)
    setCwdState(originalCwd)
    clearPathMemos()
    await rm(tmpRoot, { recursive: true, force: true })
  })

  afterAll(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    _resetCacheProfileForTesting()
    process.chdir(originalCwd)
    resetStateForTests()
    resetProjectForTesting()
    resetGlobalConfigForTests()
    clearPathMemos()
  })

  return { projectDir: () => projectDir, tmpRoot: () => tmpRoot }
}

// ---------------------------------------------------------------------------
// Tools, permissions, the parent context
// ---------------------------------------------------------------------------

// Async agents only keep ASYNC_AGENT_ALLOWED_TOOLS plus mcp__* (agentToolUtils.ts),
// so the stub tools carry an MCP name to survive resolveRunTools.
export const PROBE = 'mcp__probe__ping'
export const PROBE_RESULT = 'probe result line\n'.repeat(80)

export const plainProbe = (): Tool => stubTool({ name: PROBE, result: PROBE_RESULT })

export const allowAll: CanUseToolFn = (async (_tool: unknown, input: unknown) => ({
  behavior: 'allow',
  updatedInput: input,
})) as never

/** A parent context whose AppState is a real, mutable store. */
export type ParentContext = ToolUseContext & { store: { get: () => AppState } }

export function makeParentContext(
  tools: Tools,
  opts: {
    appState?: AppState
    agents?: AgentDefinition[]
    overrides?: Partial<ToolUseContext>
  } = {},
): ParentContext {
  let state = opts.appState ?? getDefaultAppState()
  const agents = opts.agents ?? [GENERAL_PURPOSE_AGENT]
  const setAppState = (f: (prev: AppState) => AppState) => {
    state = f(state)
  }
  return {
    options: {
      tools,
      commands: [],
      mainLoopModel: MODEL,
      thinkingConfig: { type: 'adaptive' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: false,
      agentDefinitions: { activeAgents: agents, allAgents: agents },
      debug: false,
      verbose: false,
      theme: 'dark',
    },
    getAppState: () => state,
    setAppState,
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(100),
    messages: [],
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    nestedMemoryAttachmentTriggers: new Set<string>(),
    loadedNestedMemoryPaths: new Set<string>(),
    dynamicSkillDirTriggers: new Set<string>(),
    ...opts.overrides,
    store: { get: () => state },
  } as unknown as ParentContext
}

// ---------------------------------------------------------------------------
// The scripted model
// ---------------------------------------------------------------------------

type CallModelArgs = Parameters<typeof claudeShim.queryModelWithStreaming>[0]

/** What the loop handed the model on one request, beyond the messages. */
export type ModelCall = {
  systemPrompt: string[]
  toolNames: string[]
  querySource: string | undefined
  model: string | undefined
  thinkingConfig: unknown
  isNonInteractiveSession: boolean | undefined
  allowedAgentTypes: string[] | undefined
  agentId: string | undefined
}

export type ScriptedModelHandle = {
  requests: CapturedRequest[]
  calls: ModelCall[]
  remaining: () => number
}

/**
 * Spies queryModelWithStreaming with a scriptedModel. `beforeRequest` runs
 * right before request `index` (0-based) is answered, inside the caller's
 * async context; what it returns is streamed ahead of the step.
 */
export function installScriptedModel(
  script: readonly ModelStep[],
  tools: Tools,
  beforeRequest?: (index: number, args: CallModelArgs) => void | readonly unknown[],
): ScriptedModelHandle {
  const model = scriptedModel(script, tools)
  const calls: ModelCall[] = []
  const callModel = async function* (args: CallModelArgs) {
    const options = args.options as unknown as Record<string, unknown>
    calls.push({
      systemPrompt: [...(args.systemPrompt as unknown as string[])],
      toolNames: args.tools.map(t => t.name),
      querySource: options.querySource as string | undefined,
      model: options.model as string | undefined,
      thinkingConfig: args.thinkingConfig,
      isNonInteractiveSession: options.isNonInteractiveSession as boolean | undefined,
      allowedAgentTypes: options.allowedAgentTypes as string[] | undefined,
      agentId: options.agentId as string | undefined,
    })
    const prelude = beforeRequest?.(model.requests.length, args)
    if (prelude) for (const event of prelude) yield event
    yield* model.callModel(args as never)
  }
  restoreModelSpy()
  activeModelSpy = spyOn(claudeShim, 'queryModelWithStreaming').mockImplementation(
    callModel as never,
  )
  return { requests: model.requests, calls, remaining: model.remaining }
}

// ---------------------------------------------------------------------------
// One runAgent call
// ---------------------------------------------------------------------------

type RunAgentParams = Parameters<typeof runAgent>[0]

/** What onCacheSafeParams saw, copied before runAgent's finally clears it. */
export type CacheSafeSnapshot = {
  systemPrompt: string[]
  userContext: Record<string, string>
  systemContext: Record<string, string>
  initialMessages: Message[]
  context: ToolUseContext
  readFileStateKeys: string[]
  appState: AppState
}

export type AgentRun = {
  agentId: AgentId
  requests: CapturedRequest[]
  calls: ModelCall[]
  yielded: Message[]
  unusedSteps: number
  cacheSafe: CacheSafeSnapshot | undefined
  parent: ParentContext
  error: unknown
}

export type DriveOptions = {
  agentId?: AgentId
  promptMessages?: Message[]
  script: readonly ModelStep[]
  tools: readonly Tool[]
  agentDefinition?: AgentDefinition
  parent?: ParentContext
  /** Any other runAgent parameter, over the background-agent defaults. */
  params?: Partial<RunAgentParams>
  inheritedPlanSlug?: string
  /** Runs right before request `index` (0-based) is made, inside the agent's context. */
  beforeRequest?: (index: number, args: CallModelArgs) => void | readonly unknown[]
  /** Keep the error runAgent threw in `error` instead of rethrowing it. */
  captureError?: boolean
}

/**
 * One runAgent call, wired the way resumeAgentBackground/AgentTool wire a
 * background agent: inside runWithAgentContext, isAsync, override.agentId,
 * and userContext/systemContext pinned so the memoized context of whatever
 * cwd an earlier file left does not enter the request.
 */
export async function driveAgent(opts: DriveOptions): Promise<AgentRun> {
  const agentId = opts.agentId ?? createAgentId()
  const tools = [...opts.tools] as Tools
  const agentDefinition = opts.agentDefinition ?? GENERAL_PURPOSE_AGENT
  const parent = opts.parent ?? makeParentContext(tools)
  const model = installScriptedModel(opts.script, tools, opts.beforeRequest)
  const isAsync = opts.params?.isAsync ?? true

  let cacheSafe: CacheSafeSnapshot | undefined
  const onCacheSafeParams = (p: CacheSafeParams) => {
    cacheSafe = {
      systemPrompt: [...(p.systemPrompt as unknown as string[])],
      userContext: { ...p.userContext },
      systemContext: { ...p.systemContext },
      initialMessages: [...(p.forkContextMessages ?? [])],
      context: p.toolUseContext,
      readFileStateKeys: [...p.toolUseContext.readFileState.keys()],
      appState: p.toolUseContext.getAppState(),
    }
  }

  const params: RunAgentParams = {
    agentDefinition,
    promptMessages: opts.promptMessages ?? [createUserMessage({ content: 'first task' })],
    toolUseContext: parent,
    canUseTool: allowAll,
    isAsync,
    querySource: getQuerySourceForAgent(agentDefinition.agentType, true),
    model: undefined,
    availableTools: tools,
    forkContextMessages: undefined,
    inheritedPlanSlug: opts.inheritedPlanSlug,
    onCacheSafeParams,
    ...opts.params,
    override: { agentId, userContext: {}, systemContext: {}, ...opts.params?.override },
  }

  const yielded: Message[] = []
  let error: unknown
  await runWithAgentContext(
    {
      agentId,
      parentSessionId: undefined,
      agentType: 'subagent',
      subagentName: agentDefinition.agentType,
      isBuiltIn: agentDefinition.source === 'built-in',
    } as never,
    async () => {
      try {
        for await (const m of runAgent(params)) yielded.push(m)
      } catch (e) {
        error = e
      }
    },
  )
  await flushSessionStorage()
  if (error !== undefined && !opts.captureError) throw error
  return {
    agentId,
    requests: model.requests,
    calls: model.calls,
    yielded,
    unusedSteps: model.remaining(),
    cacheSafe,
    parent,
    error,
  }
}

/** resumeAgent.ts's rebuild, verbatim: what a SendMessage continuation starts from. */
export async function rebuildLikeResume(agentId: AgentId): Promise<Message[]> {
  const transcript = await getAgentTranscript(agentId)
  if (!transcript) throw new Error(`no transcript for ${agentId}`)
  return filterWhitespaceOnlyAssistantMessages(
    filterOrphanedThinkingOnlyMessages(filterUnresolvedToolUses(transcript.messages)),
  )
}

/** First run + resumed run, the way resumeAgentBackground calls runAgent again. */
export async function runThenResume(opts: {
  tools: readonly Tool[]
  firstScript: readonly ModelStep[]
  inheritedPlanSlug?: string
  beforeFirstRequest?: (index: number) => void
  betweenRuns?: () => void | Promise<void>
}) {
  const agentId = createAgentId()
  const first = await driveAgent({
    agentId,
    promptMessages: [createUserMessage({ content: 'first task' })],
    script: opts.firstScript,
    tools: opts.tools,
    inheritedPlanSlug: opts.inheritedPlanSlug,
    beforeRequest: opts.beforeFirstRequest,
  })
  await opts.betweenRuns?.()
  const rebuilt = await rebuildLikeResume(agentId)
  const resumed = await driveAgent({
    agentId,
    promptMessages: [...rebuilt, createUserMessage({ content: 'follow-up via SendMessage' })],
    script: [{ text: 'follow-up done' }],
    tools: opts.tools,
    inheritedPlanSlug: opts.inheritedPlanSlug,
  })
  return { agentId, first, rebuilt, resumed }
}

// ---------------------------------------------------------------------------
// Reading what a run left on disk
// ---------------------------------------------------------------------------

export type SidechainEntry = {
  type: string
  uuid?: string
  parentUuid?: string | null
  isSidechain?: boolean
  agentId?: string
  message?: { role?: string; content?: unknown }
}

/** The agent's sidechain JSONL, one parsed entry per line. */
export async function readSidechain(agentId: AgentId): Promise<SidechainEntry[]> {
  const raw = await readFile(getAgentTranscriptPath(agentId), 'utf8')
  return raw
    .split('\n')
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as SidechainEntry)
}
