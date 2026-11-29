import { promises as fsp } from 'fs'
import { getSdkAgentProgressSummariesEnabled } from 'src/platform/bootstrap/state.js'
import { getSystemPrompt } from 'src/agent/prompts/prompts.js'
import { isCoordinatorMode } from 'src/agent/coordinator/coordinatorMode.js'
import { extractReadFilesFromMessages } from 'src/agent/queryHelpers.js'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { registerAsyncAgent } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import { assembleToolPool } from 'src/tools/tools.js'
import { asAgentId } from 'src/shared/types/ids.js'
import { runWithAgentContext } from 'src/agent/coordinator/agentContext.js'
import { getCwd, runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { READ_FILE_STATE_CACHE_SIZE } from 'src/shared/fs/fileStateCache.js'
import { getAgentPlanSlug } from 'src/agent/planDossier.js'
import { getPlan, getPlanSlug } from 'src/agent/plans/plans.js'
import { logForDebugging } from 'src/shared/debug.js'
import {
  createUserMessage,
  filterOrphanedThinkingOnlyMessages,
  filterUnresolvedToolUses,
  filterWhitespaceOnlyAssistantMessages,
} from 'src/agent/messages/messages.js'
import { getAgentModel } from 'src/providers/model/agent.js'
import { getQuerySourceForAgent } from 'src/agent/promptCategory.js'
import {
  getAgentTranscript,
  readAgentMetadata,
} from 'src/sessions/sessionStorage.js'
import { buildEffectiveSystemPrompt } from 'src/agent/systemPrompt.js'
import type { SystemPrompt } from 'src/agent/systemPromptType.js'
import { getTaskOutputPath } from 'src/agent/tasks/diskOutput.js'
import { getParentSessionId } from 'src/agent/coordinator/teammate.js'
import { runAsyncAgentLifecycle } from 'src/tools/AgentTool/agentToolUtils.js'
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js'
import { FORK_AGENT, isForkSubagentEnabled } from 'src/tools/AgentTool/forkSubagent.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js'
import { applyReadOnly } from 'src/tools/AgentTool/readOnlyAgent.js'
import { withRequestedEffort } from 'src/tools/AgentTool/subagentThinking.js'
import { runAgent } from 'src/tools/AgentTool/runAgent.js'
import type { AgentMetadata } from 'src/sessions/indexing/agents.js'

export type ResumeAgentResult = {
  agentId: string
  description: string
  outputFile: string
}

/**
 * The definition a resumed agent runs under: the one it was launched as, by
 * the agentType its metadata recorded, with the `readOnly` and `effort` it was
 * launched with re-applied. Resume skips filterDeniedAgents re-gating — the
 * original spawn already passed the permission checks.
 */
export function resumedAgentDefinition(
  meta: AgentMetadata | null,
  activeAgents: readonly AgentDefinition[],
): { selectedAgent: AgentDefinition; isResumedFork: boolean } {
  if (meta?.agentType === FORK_AGENT.agentType) {
    return { selectedAgent: FORK_AGENT, isResumedFork: true }
  }
  const launchedAs =
    (meta?.agentType && activeAgents.find(a => a.agentType === meta.agentType)) ||
    GENERAL_PURPOSE_AGENT
  return {
    selectedAgent: withRequestedEffort(applyReadOnly(launchedAs, meta?.readOnly, false), meta?.effort, false),
    isResumedFork: false,
  }
}

export async function resumeAgentBackground({
  agentId,
  prompt,
  toolUseContext,
  canUseTool,
}: {
  agentId: string
  prompt: string
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
}): Promise<ResumeAgentResult> {
  const startTime = Date.now()
  const appState = toolUseContext.getAppState()
  // In-process teammates get a no-op setAppState; setAppStateForTasks
  // reaches the root store so task registration/progress/kill stay visible.
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
  const permissionMode = appState.toolPermissionContext.mode

  const [transcript, meta] = await Promise.all([
    getAgentTranscript(asAgentId(agentId)),
    readAgentMetadata(asAgentId(agentId)),
  ])
  if (!transcript) {
    throw new Error(`No transcript found for agent ID: ${agentId}`)
  }
  const resumedMessages = filterWhitespaceOnlyAssistantMessages(
    filterOrphanedThinkingOnlyMessages(
      filterUnresolvedToolUses(transcript.messages),
    ),
  )
  // Best-effort: if the original worktree was removed externally, fall back
  // to parent cwd rather than crashing on chdir later.
  const resumedWorktreePath = meta?.worktreePath
    ? await fsp.stat(meta.worktreePath).then(
        s => (s.isDirectory() ? meta.worktreePath : undefined),
        () => {
          logForDebugging(
            `Resumed worktree ${meta.worktreePath} no longer exists; falling back to parent cwd`,
          )
          return undefined
        },
      )
    : undefined
  if (resumedWorktreePath) {
    // Bump mtime so stale-worktree cleanup doesn't delete a just-resumed worktree (#22355)
    const now = new Date()
    await fsp.utimes(resumedWorktreePath, now, now)
  }

  const { selectedAgent, isResumedFork } = resumedAgentDefinition(
    meta,
    toolUseContext.options.agentDefinitions.activeAgents,
  )

  const uiDescription = meta?.description ?? '(resumed)'

  let forkParentSystemPrompt: SystemPrompt | undefined
  if (isResumedFork) {
    if (toolUseContext.renderedSystemPrompt) {
      forkParentSystemPrompt = toolUseContext.renderedSystemPrompt
    } else {
      const mainThreadAgentDefinition = appState.agent
        ? appState.agentDefinitions.activeAgents.find(
            a => a.agentType === appState.agent,
          )
        : undefined
      const additionalWorkingDirectories = Array.from(
        appState.toolPermissionContext.additionalWorkingDirectories.keys(),
      )
      const defaultSystemPrompt = await getSystemPrompt(
        toolUseContext.options.tools,
        toolUseContext.options.mainLoopModel,
        additionalWorkingDirectories,
        toolUseContext.options.mcpClients,
      )
      forkParentSystemPrompt = buildEffectiveSystemPrompt({
        mainThreadAgentDefinition,
        toolUseContext,
        customSystemPrompt: toolUseContext.options.customSystemPrompt,
        defaultSystemPrompt,
        appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
      })
    }
    if (!forkParentSystemPrompt) {
      throw new Error(
        'Cannot resume fork agent: unable to reconstruct parent system prompt',
      )
    }
  }

  // Resolve model for analytics metadata (runAgent resolves its own internally)
  const resolvedAgentModel = getAgentModel(
    selectedAgent.model,
    toolUseContext.options.mainLoopModel,
    undefined,
    permissionMode,
  )

  const workerPermissionContext = {
    ...appState.toolPermissionContext,
    mode: selectedAgent.permissionMode ?? 'acceptEdits',
  }
  const workerTools = isResumedFork
    ? toolUseContext.options.tools
    : assembleToolPool(workerPermissionContext, appState.mcp.tools)

  // Same propagation rule as the fresh-spawn path in AgentTool.tsx — see
  // there for the rationale. Resume happens from the parent's context, so
  // toolUseContext.agentId being set means the resume call is itself nested.
  const parentPlanSlug = toolUseContext.agentId
    ? getAgentPlanSlug(toolUseContext.agentId)
    : getPlan() !== null
      ? getPlanSlug()
      : undefined

  const runAgentParams: Parameters<typeof runAgent>[0] = {
    agentDefinition: selectedAgent,
    promptMessages: [
      ...resumedMessages,
      createUserMessage({ content: prompt }),
    ],
    toolUseContext,
    canUseTool,
    isAsync: true,
    // Runs in the background, with the tools its first run had (toolFilter.ts).
    toolFilter: meta?.toolFilter ?? 'async',
    querySource: getQuerySourceForAgent(
      selectedAgent.agentType,
      isBuiltInAgent(selectedAgent),
    ),
    model: undefined,
    inheritedPlanSlug: parentPlanSlug,
    // The transcript part of promptMessages: recorded already, setup done.
    resumedMessageCount: resumedMessages.length,
    // Fork resume: pass parent's system prompt (cache-identical prefix).
    // Non-fork: undefined → runAgent recomputes under wrapWithCwd so
    // getCwd() sees resumedWorktreePath.
    override: isResumedFork
      ? { systemPrompt: forkParentSystemPrompt }
      : undefined,
    availableTools: workerTools,
    // Transcript already contains the parent context slice from the
    // original fork. Re-supplying it would cause duplicate tool_use IDs.
    forkContextMessages: undefined,
    // What the agent had read before it stopped, rebuilt as /resume does for
    // the main thread. Started empty, every file it held was "not read yet".
    readFileState: extractReadFilesFromMessages(
      resumedMessages,
      resumedWorktreePath ?? getCwd(),
      READ_FILE_STATE_CACHE_SIZE,
    ),
    ...(isResumedFork && { useExactTools: true }),
    // Re-persist so metadata survives runAgent's writeAgentMetadata overwrite
    worktreePath: resumedWorktreePath,
    description: meta?.description,
    readOnly: meta?.readOnly,
    effort: meta?.effort,
  }

  // Skip name-registry write — original entry persists from the initial spawn
  const agentBackgroundTask = registerAsyncAgent({
    agentId,
    description: uiDescription,
    prompt,
    selectedAgent,
    setAppState: rootSetAppState,
    toolUseId: toolUseContext.toolUseId,
    // Footer-panel nesting follows whoever resumed the agent, which is also
    // who its output now flows back to.
    parentAgentId: toolUseContext.agentId,
  })

  const metadata = {
    prompt,
    resolvedAgentModel,
    isBuiltInAgent: isBuiltInAgent(selectedAgent),
    startTime,
    agentType: selectedAgent.agentType,
    isAsync: true,
  }

  const asyncAgentContext = {
    agentId,
    parentSessionId: getParentSessionId(),
    agentType: 'subagent' as const,
    subagentName: selectedAgent.agentType,
    isBuiltIn: isBuiltInAgent(selectedAgent),
  }

  const wrapWithCwd = <T>(fn: () => T): T =>
    resumedWorktreePath ? runWithCwdOverride(resumedWorktreePath, fn) : fn()

  void runWithAgentContext(asyncAgentContext, () =>
    wrapWithCwd(() =>
      runAsyncAgentLifecycle({
        taskId: agentBackgroundTask.agentId,
        abortController: agentBackgroundTask.abortController!,
        makeStream: onCacheSafeParams =>
          runAgent({
            ...runAgentParams,
            override: {
              ...runAgentParams.override,
              agentId: asAgentId(agentBackgroundTask.agentId),
              abortController: agentBackgroundTask.abortController!,
            },
            onCacheSafeParams,
          }),
        metadata,
        description: uiDescription,
        toolUseContext,
        rootSetAppState,
        agentIdForCleanup: agentId,
        enableSummarization:
          isCoordinatorMode() ||
          isForkSubagentEnabled() ||
          getSdkAgentProgressSummariesEnabled(),
        getWorktreeResult: async () =>
          resumedWorktreePath ? { worktreePath: resumedWorktreePath } : {},
      }),
    ),
  )

  return {
    agentId,
    description: uiDescription,
    outputFile: getTaskOutputPath(agentId),
  }
}
