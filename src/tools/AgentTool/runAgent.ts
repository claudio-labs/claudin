import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import uniqBy from 'lodash-es/uniqBy.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { isLeanGitInstructionsEnabled } from 'src/tools/BashTool/prompt.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { getCommand, getSkillToolCommands, hasCommand } from 'src/commands/commands.js'
import {
  DEFAULT_AGENT_PROMPT,
  enhanceSystemPromptWithEnvDetails,
} from 'src/agent/prompts/prompts.js'
import type { QuerySource } from 'src/agent/prompts/querySource.js'
import { getSystemContext, getUserContext } from 'src/agent/context.js'
import { pathInAllowedWorkingPath } from 'src/permissions/filePermissions.js'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import { query } from 'src/agent/query.js'
import { cleanupAgentTracking } from 'src/providers/cache/promptCacheBreakDetection.js'
import { cleanupLagMarkerKey } from 'src/providers/shims/claude/lagCacheMarker.js'
import { cancelKeepAlive } from 'src/agent/cache/anthropic/keepAlive.js'
import {
  connectToServer,
  fetchToolsForClient,
} from 'src/mcp/client.js'
import { getMcpConfigByName } from 'src/mcp/config.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from 'src/mcp/types.js'
import type { Tool, Tools, ToolUseContext } from 'src/tools/Tool.js'
import { killShellTasksForAgent } from 'src/agent/tasks/LocalShellTask/killShellTasks.js'
import type { Command } from 'src/shared/types/command.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type {
  AssistantMessage,
  Message,
  ProgressMessage,
  RequestStartEvent,
  StreamEvent,
  SystemCompactBoundaryMessage,
  TombstoneMessage,
  ToolUseSummaryMessage,
  UserMessage,
} from 'src/shared/types/message.js'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import type { Attachment } from 'src/agent/attachments/types.js'
import { AbortError } from 'src/shared/errors.js'
import {
  cloneFileStateCache,
  createFileStateCacheWithSizeLimit,
  type FileStateCache,
  READ_FILE_STATE_CACHE_SIZE,
} from 'src/shared/fs/fileStateCache.js'
import {
  type CacheSafeParams,
  createSubagentContext,
} from 'src/agent/coordinator/forkedAgent.js'
import { registerFrontmatterHooks } from 'src/platform/lifecycleHooks/registerFrontmatterHooks.js'
import { clearSessionHooks } from 'src/platform/lifecycleHooks/sessionHooks.js'
import { executeSubagentStartHooks } from 'src/platform/lifecycleHooks/hooks.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { extractNestedMemoryPathsFromMessages } from 'src/agent/queryHelpers.js'
import { isLoggableMessage } from 'src/sessions/pure/logging.js'
import { getAgentModel, type AgentModelAlias } from 'src/providers/model/agent.js'
import { getDefaultEffortForModel, modelSupportsEffort, type EffortLevel } from 'src/providers/effort/effort.js'
import {
  clearAgentPlanSlug,
  getPlanPathForSlug,
  loadDossier,
  renderDossierForSubagent,
  revalidateDossier,
  setAgentPlanSlug,
} from 'src/agent/planDossier.js'
import { getPlan, getPlanSlug } from 'src/agent/plans/plans.js'
import { resolveAgentPermissionMode } from 'src/tools/AgentTool/agentPermissionMode.js'
import { buildSubagentPlanModeAttachment } from 'src/tools/AgentTool/subagentPlanMode.js'
import { resolveSubagentEffort, subagentThinkingConfig } from 'src/tools/AgentTool/subagentThinking.js'
import {
  clearAgentTranscriptSubdir,
  recordSidechainTranscript,
  setAgentTranscriptSubdir,
  writeAgentMetadata,
} from 'src/sessions/sessionStorage.js'
import {
  isRestrictedToPluginOnly,
  isSourceAdminTrusted,
} from 'src/platform/settings/pluginOnlyPolicy.js'
import {
  asSystemPrompt,
  type SystemPrompt,
} from 'src/agent/systemPromptType.js'
import { createAgentId } from 'src/shared/data/uuid.js'
import { hintGc } from 'src/shared/proc/gc.js'
import { scopeChildAgentDefinitions } from 'src/tools/AgentTool/agentToolUtils.js'
import { type AgentDefinition, isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js'
import { resolveRunTools, type ToolFilter } from 'src/tools/AgentTool/toolFilter.js'

/**
 * Initialize agent-specific MCP servers
 * Agents can define their own MCP servers in their frontmatter that are additive
 * to the parent's MCP clients. These servers are connected when the agent starts
 * and cleaned up when the agent finishes.
 *
 * @param agentDefinition The agent definition with optional mcpServers
 * @param parentClients MCP clients inherited from parent context
 * @returns Merged clients (parent + agent-specific), agent MCP tools, and cleanup function
 */
async function initializeAgentMcpServers(
  agentDefinition: AgentDefinition,
  parentClients: MCPServerConnection[],
): Promise<{
  clients: MCPServerConnection[]
  tools: Tools
  cleanup: () => Promise<void>
}> {
  // If no agent-specific servers defined, return parent clients as-is
  if (!agentDefinition.mcpServers?.length) {
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }

  // When MCP is locked to plugin-only, skip frontmatter MCP servers for
  // USER-CONTROLLED agents only. Plugin, built-in, and policySettings agents
  // are admin-trusted — their frontmatter MCP is part of the admin-approved
  // surface. Blocking them (as the first cut did) breaks plugin agents that
  // legitimately need MCP, contradicting "plugin-provided always loads."
  const agentIsAdminTrusted = isSourceAdminTrusted(agentDefinition.source)
  if (isRestrictedToPluginOnly('mcp') && !agentIsAdminTrusted) {
    logForDebugging(
      `[Agent: ${agentDefinition.agentType}] Skipping MCP servers: strictPluginOnlyCustomization locks MCP to plugin-only (agent source: ${agentDefinition.source})`,
    )
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }

  const agentClients: MCPServerConnection[] = []
  // Track which clients were newly created (inline definitions) vs. shared from parent
  // Only newly created clients should be cleaned up when the agent finishes
  const newlyCreatedClients: MCPServerConnection[] = []
  const agentTools: Tool[] = []

  for (const spec of agentDefinition.mcpServers) {
    let config: ScopedMcpServerConfig | null = null
    let name: string
    let isNewlyCreated = false

    if (typeof spec === 'string') {
      // Reference by name - look up in existing MCP configs
      // This uses the memoized connectToServer, so we may get a shared client
      name = spec
      config = getMcpConfigByName(spec)
      if (!config) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] MCP server not found: ${spec}`,
          { level: 'warn' },
        )
        continue
      }
    } else {
      // Inline definition as { [name]: config }
      // These are agent-specific servers that should be cleaned up
      const entries = Object.entries(spec)
      if (entries.length !== 1) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Invalid MCP server spec: expected exactly one key`,
          { level: 'warn' },
        )
        continue
      }
      const [serverName, serverConfig] = entries[0]!
      name = serverName
      config = {
        ...serverConfig,
        scope: 'dynamic' as const,
      } as ScopedMcpServerConfig
      isNewlyCreated = true
    }

    // Connect to the server
    const client = await connectToServer(name, config)
    agentClients.push(client)
    if (isNewlyCreated) {
      newlyCreatedClients.push(client)
    }

    // Fetch tools if connected
    if (client.type === 'connected') {
      const tools = await fetchToolsForClient(client)
      agentTools.push(...tools)
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Connected to MCP server '${name}' with ${tools.length} tools`,
      )
    } else {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Failed to connect to MCP server '${name}': ${client.type}`,
        { level: 'warn' },
      )
    }
  }

  // Create cleanup function for agent-specific servers
  // Only clean up newly created clients (inline definitions), not shared/referenced ones
  // Shared clients (referenced by string name) are memoized and used by the parent context
  const cleanup = async () => {
    for (const client of newlyCreatedClients) {
      if (client.type === 'connected') {
        try {
          await client.cleanup()
        } catch (error) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Error cleaning up MCP server '${client.name}': ${error}`,
            { level: 'warn' },
          )
        }
      }
    }
  }

  // Return merged clients (parent + agent-specific) and agent tools
  return {
    clients: [...parentClients, ...agentClients],
    tools: agentTools,
    cleanup,
  }
}

type QueryMessage =
  | StreamEvent
  | RequestStartEvent
  | Message
  | ToolUseSummaryMessage
  | TombstoneMessage

/**
 * Type guard to check if a message from query() is a recordable Message type.
 * Matches the types we want to record: assistant, user, progress, or system compact_boundary.
 */
function isRecordableMessage(
  msg: QueryMessage,
): msg is
  | AssistantMessage
  | UserMessage
  | ProgressMessage
  | SystemCompactBoundaryMessage {
  return (
    msg.type === 'assistant' ||
    msg.type === 'user' ||
    msg.type === 'progress' ||
    (msg.type === 'system' &&
      'subtype' in msg &&
      msg.subtype === 'compact_boundary')
  )
}

export async function* runAgent({
  agentDefinition,
  promptMessages,
  toolUseContext,
  canUseTool,
  isAsync,
  canShowPermissionPrompts,
  forkContextMessages,
  querySource,
  override,
  readFileState,
  model,
  maxTurns,
  preserveToolUseResults,
  isTeammateOwnLoop,
  availableTools,
  allowedTools,
  onCacheSafeParams,
  useExactTools,
  worktreePath,
  description,
  readOnly,
  effort,
  toolFilter = isAsync ? 'async' : 'sync',
  transcriptSubdir,
  onQueryProgress,
  agentName,
  inheritedPlanSlug,
  resumedHistory,
}: {
  agentDefinition: AgentDefinition
  promptMessages: Message[]
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  isAsync: boolean
  /** Whether this agent can show permission prompts. Defaults to !isAsync.
   * Set to true for in-process teammates that run async but share the terminal. */
  canShowPermissionPrompts?: boolean
  forkContextMessages?: Message[]
  querySource: QuerySource
  override?: {
    userContext?: { [k: string]: string }
    systemContext?: { [k: string]: string }
    systemPrompt?: SystemPrompt
    abortController?: AbortController
    agentId?: AgentId
  }
  /** What a resumed agent had read, rebuilt from its own transcript. Without
   * it a fork clones its parent's state and a fresh agent starts empty. */
  readFileState?: FileStateCache
  model?: AgentModelAlias
  maxTurns?: number
  /** Preserve toolUseResult on messages for subagents with viewable transcripts */
  preserveToolUseResults?: boolean
  /** Set by inProcessRunner for a teammate's own loop, so the attachment
   * producers that read session-scoped state (mailbox, shared task list) can
   * tell it apart from a sub-agent it spawns. */
  isTeammateOwnLoop?: boolean
  /** Precomputed tool pool for the worker agent. Computed by the caller
   * (AgentTool.tsx) to avoid a circular dependency between runAgent and tools.ts.
   * Always contains the full tool pool assembled with the worker's own permission
   * mode, independent of the parent's tool restrictions. */
  availableTools: Tools
  /** Tool permission rules to add to the agent's session allow rules.
   * When provided, replaces ALL allow rules so the agent only has what's
   * explicitly listed (parent approvals don't leak through). */
  allowedTools?: string[]
  /** Optional callback invoked with CacheSafeParams after constructing the agent's
   * system prompt, context, and tools. Used by background summarization to fork
   * the agent's conversation for periodic progress summaries. */
  onCacheSafeParams?: (params: CacheSafeParams) => void
  /** When true, use availableTools directly without filtering through
   * resolveAgentTools(). Also inherits the parent's thinkingConfig and
   * isNonInteractiveSession instead of overriding them. Used by the fork
   * subagent path to produce byte-identical API request prefixes for
   * prompt cache hits. */
  useExactTools?: boolean
  /** Worktree path if the agent was spawned with isolation: "worktree".
   * Persisted to metadata so resume can restore the correct cwd. */
  worktreePath?: string
  /** Original task description from AgentTool input. Persisted to metadata
   * so a resumed agent's notification can show the original description. */
  description?: string
  /** The spawn's `readOnly`, persisted so a resume re-applies it. */
  readOnly?: boolean
  /** The spawn's `effort`, persisted so a resume re-applies it. */
  effort?: EffortLevel
  /** The filter that picks this run's tools; defaults to how it runs. A resume
   * passes its first run's, persisted here — see toolFilter.ts. */
  toolFilter?: ToolFilter
  /** Optional subdirectory under subagents/ to group this agent's transcript
   * with related ones (e.g. workflows/<runId> for workflow subagents). */
  transcriptSubdir?: string
  /** Optional callback fired on every message yielded by query() — including
   * stream_event deltas that runAgent otherwise drops. Use to detect liveness
   * during long single-block streams (e.g. thinking) where no assistant
   * message is yielded for >60s. */
  onQueryProgress?: () => void
  /** Agent name (team member name) for routing resolution */
  agentName?: string
  /** Plan slug inherited from a parent in plan mode. When defined and the
   * sub-agent is eligible, the dossier from {slug}.dossier.json is injected
   * into initialMessages. Propagates through nested sub-agents (A → B → C). */
  inheritedPlanSlug?: string
  /** Set by resumeAgent: the agent's own transcript, in its sidechain already.
   * It goes first, and only what follows it is recorded. */
  resumedHistory?: Message[]
}): AsyncGenerator<Message, void> {
  // Track subagent usage for feature discovery

  const appState = toolUseContext.getAppState()
  const permissionMode = appState.toolPermissionContext.mode
  // Always-shared channel to the root AppState store. toolUseContext.setAppState
  // is a no-op when the *parent* is itself an async agent (nested async→async),
  // so session-scoped writes (hooks, bash tasks) must go through this instead.
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState

  const resolvedAgentModel = getAgentModel(
    agentDefinition.model,
    toolUseContext.options.mainLoopModel,
    model,
    permissionMode,
  )

  const effectiveModel = resolvedAgentModel

  const agentId = override?.agentId ? override.agentId : createAgentId()

  // Route this agent's transcript into a grouping subdirectory if requested
  // (e.g. workflow subagents write to subagents/workflows/<runId>/).
  if (transcriptSubdir) {
    setAgentTranscriptSubdir(agentId, transcriptSubdir)
  }

  // Handle message forking for context sharing
  // Filter out incomplete tool calls from parent messages to avoid API errors
  const contextMessages: Message[] = forkContextMessages
    ? filterIncompleteToolCalls(forkContextMessages)
    : []
  const initialMessages: Message[] = [
    ...(resumedHistory ?? []),
    ...contextMessages,
    ...promptMessages,
  ]
  // The spawn's setup a resumed history already holds is not attached again;
  // what came after the spawn (a plan mode, an accepted plan) still is.
  const historyHolds = (matches: (a: Attachment) => boolean): boolean =>
    resumedHistory?.some(m => m.type === 'attachment' && matches(m.attachment)) ?? false

  // Plan dossier injection: when a parent session has an accepted plan,
  // load + revalidate the dossier and surface it to the sub-agent so it
  // doesn't redundantly re-explore. Skip when:
  //  - fork path is in use (forkContextMessages already carries full parent context)
  //  - no plan slug can be resolved (no active plan in the parent session)
  // A type with a zero SUBAGENT_BUDGET_PCT entry (Explore) gets no dossier:
  // renderDossierForSubagent returns null for it.
  const resolvedPlanSlug =
    inheritedPlanSlug ??
    (forkContextMessages === undefined && getPlan() !== null
      ? getPlanSlug()
      : undefined)
  if (resolvedPlanSlug) {
    setAgentPlanSlug(agentId, resolvedPlanSlug)
  }
  if (
    resolvedPlanSlug &&
    forkContextMessages === undefined &&
    !historyHolds(a => a.type === 'hook_additional_context' && a.hookName === 'PlanDossier')
  ) {
    const dossier = await loadDossier(resolvedPlanSlug)
    if (dossier) {
      const revalidated = await revalidateDossier(dossier)
      const rendered = renderDossierForSubagent(
        revalidated,
        agentDefinition.agentType,
        resolvedAgentModel,
        getPlanPathForSlug(resolvedPlanSlug),
      )
      if (rendered) {
        initialMessages.push(
          createAttachmentMessage({
            type: 'hook_additional_context',
            content: [rendered.text],
            hookName: 'PlanDossier',
            toolUseID: randomUUID(),
            hookEvent: 'SubagentStart',
          }),
        )
      }
    }
  }

  const agentReadFileState =
    readFileState ??
    (forkContextMessages !== undefined
      ? cloneFileStateCache(toolUseContext.readFileState)
      : createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE))

  const [baseUserContext, baseSystemContext] = await Promise.all([
    override?.userContext ?? getUserContext(),
    override?.systemContext ?? getSystemContext(),
  ])

  // Read-only agents (Plan) don't act on commit/PR/lint rules from
  // CLAUDE.md — the main agent has full context and interprets their output.
  // Explicit override.userContext from callers is preserved untouched.
  const shouldOmitClaudeMd =
    agentDefinition.omitClaudeMd && !override?.userContext
  const { claudeMd: _omittedClaudeMd, ...userContextNoClaudeMd } =
    baseUserContext
  const resolvedUserContext = shouldOmitClaudeMd
    ? userContextNoClaudeMd
    : baseUserContext

  // The memory-index-only omission. claudeMd reaches the agent through the
  // claude_md_delta attachment (prependUserContext filters the key out), so
  // the flag only has to reach the pipeline — the producer applies the
  // AutoMem/TeamMem filter itself. Moot when the whole family is omitted.
  const shouldOmitMemoryIndexes =
    !shouldOmitClaudeMd &&
    agentDefinition.omitMemoryIndexes === true &&
    !override?.userContext &&
    !isEnvTruthy(process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT)

  // Agents that don't need stale gitStatus (up to 40KB) opt out via
  // omitGitStatus. Read-only search agents (Plan) can run
  // `git status` themselves for fresh data; web-only agents (WebResearcher)
  // never touch git. The Code agent opts out too, under the same
  // kill-switch as its memory-index omission.
  const shouldOmitGitStatus =
    agentDefinition.omitGitStatus === true &&
    !(
      agentDefinition.omitMemoryIndexes === true &&
      isEnvTruthy(process.env.CLAUDIN_DISABLE_SLIM_CODE_AGENT)
    )
  const { gitStatus: _omittedGitStatus, ...systemContextNoGit } =
    baseSystemContext
  const resolvedSystemContext = shouldOmitGitStatus
    ? systemContextNoGit
    : baseSystemContext

  // Agents that never commit or open a PR (read-only briefs, Plan, the web
  // researchers) skip the commit/PR protocol attachment. It ships with the
  // lean protocol text, so it waits on the same A/B flag.
  const shouldOmitGitInstructions =
    agentDefinition.omitGitInstructions === true &&
    isLeanGitInstructionsEnabled()

  // Override permission mode if agent defines one
  // However, don't override if parent is in bypassPermissions or acceptEdits mode - those should always take precedence
  // For async agents, also set shouldAvoidPermissionPrompts since they can't show UI
  const agentPermissionMode = agentDefinition.permissionMode
  const agentGetAppState = () => {
    const state = toolUseContext.getAppState()
    let toolPermissionContext = state.toolPermissionContext

    // Override permission mode if the agent defines one — unless the parent's
    // mode wins (bypassPermissions, acceptEdits, plan, auto).
    const resolvedMode = resolveAgentPermissionMode(
      toolPermissionContext.mode,
      agentPermissionMode,
    )
    if (resolvedMode !== toolPermissionContext.mode) {
      toolPermissionContext = {
        ...toolPermissionContext,
        mode: resolvedMode,
      }
    }

    // Set flag to auto-deny prompts for agents that can't show UI
    // Use explicit canShowPermissionPrompts if provided, otherwise:
    //   - bubble mode: always show prompts (bubbles to parent terminal)
    //   - default: !isAsync (sync agents show prompts, async agents don't)
    const shouldAvoidPrompts =
      canShowPermissionPrompts !== undefined
        ? !canShowPermissionPrompts
        : agentPermissionMode === 'bubble'
          ? false
          : isAsync
    if (shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        shouldAvoidPermissionPrompts: true,
      }
    }

    // For background agents that can show prompts, await automated checks
    // (classifier, permission hooks) before showing the permission dialog.
    // Since these are background agents, waiting is fine — the user should
    // only be interrupted when automated checks can't resolve the permission.
    // This applies to bubble mode (always) and explicit canShowPermissionPrompts.
    if (isAsync && !shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        awaitAutomatedChecksBeforeDialog: true,
      }
    }

    // Scope tool permissions: when allowedTools is provided, use them as session rules.
    // IMPORTANT: Preserve cliArg rules (from SDK's --allowedTools) since those are
    // explicit permissions from the SDK consumer that should apply to all agents.
    // Only clear session-level rules from the parent to prevent unintended leakage.
    if (allowedTools !== undefined) {
      toolPermissionContext = {
        ...toolPermissionContext,
        alwaysAllowRules: {
          // Preserve SDK-level permissions from --allowedTools
          cliArg: state.toolPermissionContext.alwaysAllowRules.cliArg,
          // Use the provided allowedTools as session-level permissions
          session: [...allowedTools],
        },
      }
    }

    // An isolated agent's worktree is under the main checkout, which the
    // session's directory may not hold: the session is in a worktree itself,
    // or started in a subdirectory. Without this the agent's Reads there are
    // asked about or denied, and bring no rules or memories.
    if (
      worktreePath !== undefined &&
      !pathInAllowedWorkingPath(worktreePath, toolPermissionContext)
    ) {
      toolPermissionContext = {
        ...toolPermissionContext,
        additionalWorkingDirectories: new Map([
          ...toolPermissionContext.additionalWorkingDirectories,
          [worktreePath, { path: worktreePath, source: 'session' }],
        ]),
      }
    }

    // Override effort level if agent defines one; otherwise the parent's, one
    // level down when raised above its model's default (subagentThinking.ts).
    const effortValue = resolveSubagentEffort({
      defined: agentDefinition.effort,
      parent: state.effortValue,
      useExactTools: useExactTools === true,
      parentDefault: getDefaultEffortForModel(toolUseContext.options.mainLoopModel),
    })

    if (
      toolPermissionContext === state.toolPermissionContext &&
      effortValue === state.effortValue
    ) {
      return state
    }
    return {
      ...state,
      toolPermissionContext,
      effortValue,
    }
  }

  // declaredAllowedAgentTypes: when this agent declares `Agent(TypeA, TypeB)` in
  // its tools, restrict which agent types IT may spawn. Threaded into the child's
  // agentDefinitions below so AgentTool.call() enforces it (without this, the
  // parsed restriction is discarded and the agent can spawn ANY type — incl.
  // itself, i.e. unbounded recursion). Fork children inherit the parent's scope.
  const { resolvedTools, allowedAgentTypes: declaredAllowedAgentTypes } =
    useExactTools
      ? { resolvedTools: availableTools, allowedAgentTypes: undefined }
      : resolveRunTools(agentDefinition, availableTools, isAsync, toolFilter)

  const additionalWorkingDirectories = Array.from(
    appState.toolPermissionContext.additionalWorkingDirectories.keys(),
  )

  const agentSystemPrompt = override?.systemPrompt
    ? override.systemPrompt
    : asSystemPrompt(
        await getAgentSystemPrompt(
          agentDefinition,
          toolUseContext,
          resolvedAgentModel,
          additionalWorkingDirectories,
          resolvedTools,
        ),
      )

  // Determine abortController:
  // - Override takes precedence
  // - Async agents get a new unlinked controller (runs independently)
  // - Sync agents share parent's controller
  const agentAbortController = override?.abortController
    ? override.abortController
    : isAsync
      ? new AbortController()
      : toolUseContext.abortController

  // Execute SubagentStart hooks and collect additional context
  const additionalContexts: string[] = []
  for await (const hookResult of executeSubagentStartHooks(
    agentId,
    agentDefinition.agentType,
    agentAbortController.signal,
  )) {
    if (
      hookResult.additionalContexts &&
      hookResult.additionalContexts.length > 0
    ) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }

  // Add SubagentStart hook context as a user message (consistent with SessionStart/UserPromptSubmit)
  if (additionalContexts.length > 0) {
    const contextMessage = createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'SubagentStart',
      toolUseID: randomUUID(),
      hookEvent: 'SubagentStart',
    })
    initialMessages.push(contextMessage)
  }

  // Register agent's frontmatter hooks (scoped to agent lifecycle)
  // Pass isAgent=true to convert Stop hooks to SubagentStop (since subagents trigger SubagentStop)
  // Same admin-trusted gate for frontmatter hooks: under ["hooks"] alone
  // (skills/agents not locked), user agents still load — block their
  // frontmatter-hook REGISTRATION here where source is known, rather than
  // blanket-blocking all session hooks at execution time (which would
  // also kill plugin agents' hooks).
  const hooksAllowedForThisAgent =
    !isRestrictedToPluginOnly('hooks') ||
    isSourceAdminTrusted(agentDefinition.source)
  if (agentDefinition.hooks && hooksAllowedForThisAgent) {
    registerFrontmatterHooks(
      rootSetAppState,
      agentId,
      agentDefinition.hooks,
      `agent '${agentDefinition.agentType}'`,
      true, // isAgent - converts Stop to SubagentStop
    )
  }

  // Preload skills from agent frontmatter
  const skillsToPreload = resumedHistory ? [] : (agentDefinition.skills ?? [])
  if (skillsToPreload.length > 0) {
    const allSkills = await getSkillToolCommands(getOriginalCwd())

    // Filter valid skills and warn about missing ones
    const validSkills: Array<{
      skillName: string
      skill: (typeof allSkills)[0] & { type: 'prompt' }
    }> = []

    for (const skillName of skillsToPreload) {
      // Resolve the skill name, trying multiple strategies:
      // 1. Exact match (hasCommand checks name, userFacingName, aliases)
      // 2. Fully-qualified with agent's plugin prefix (e.g., "my-skill" → "plugin:my-skill")
      // 3. Suffix match on ":skillName" for plugin-namespaced skills
      const resolvedName = resolveSkillName(
        skillName,
        allSkills,
        agentDefinition,
      )
      if (!resolvedName) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' specified in frontmatter was not found`,
          { level: 'warn' },
        )
        continue
      }

      const skill = getCommand(resolvedName, allSkills)
      if (skill.type !== 'prompt') {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' is not a prompt-based skill`,
          { level: 'warn' },
        )
        continue
      }
      validSkills.push({ skillName, skill })
    }

    // Load all skill contents concurrently and add to initial messages
    const { formatSkillLoadingMetadata } = await import(
      'src/agent/input/processSlashCommand.js'
    )
    const loaded = await Promise.all(
      validSkills.map(async ({ skillName, skill }) => ({
        skillName,
        skill,
        content: await skill.getPromptForCommand('', toolUseContext),
      })),
    )
    for (const { skillName, skill, content } of loaded) {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Preloaded skill '${skillName}'`,
      )

      // Add command-message metadata so the UI shows which skill is loading
      const metadata = formatSkillLoadingMetadata(
        skillName,
        skill.progressMessage,
      )

      initialMessages.push(
        createUserMessage({
          content: [{ type: 'text', text: metadata }, ...content],
          isMeta: true,
        }),
      )
    }
  }

  // Initialize agent-specific MCP servers (additive to parent's servers)
  const {
    clients: mergedMcpClients,
    tools: agentMcpTools,
    cleanup: mcpCleanup,
  } = await initializeAgentMcpServers(
    agentDefinition,
    toolUseContext.options.mcpClients,
  )

  // Merge agent MCP tools with resolved agent tools, deduplicating by name.
  // resolvedTools is already deduplicated (see resolveAgentTools), so skip
  // the spread + uniqBy overhead when there are no agent-specific MCP tools.
  const allTools =
    agentMcpTools.length > 0
      ? uniqBy([...resolvedTools, ...agentMcpTools], 'name')
      : resolvedTools

  // Plan-mode brief for the child's OPENING turn. The attachment pipeline is
  // the wrong place for it: for a sub-agent it only ever runs mid-tool-loop,
  // where the reminder is merged into the tool_result's own user turn and
  // reads as injected page content (#224, see subagentPlanMode.ts). Worded
  // from the child's real tool list, so an agent without ExitPlanMode is not
  // told to write a plan file with tools it does not have.
  const planModeBrief = historyHolds(a => a.type === 'plan_mode' && a.isSubAgent === true)
    ? null
    : buildSubagentPlanModeAttachment({
        mode: resolveAgentPermissionMode(permissionMode, agentPermissionMode),
        agentId,
        toolNames: new Set(allTools.map(t => t.name)),
      })
  if (planModeBrief) {
    initialMessages.push(createAttachmentMessage(planModeBrief))
  }

  // Build agent-specific options
  const agentOptions: ToolUseContext['options'] = {
    isNonInteractiveSession: useExactTools
      ? toolUseContext.options.isNonInteractiveSession
      : isAsync
        ? true
        : (toolUseContext.options.isNonInteractiveSession ?? false),
    appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
    tools: allTools,
    commands: [],
    debug: toolUseContext.options.debug,
    verbose: toolUseContext.options.verbose,
    mainLoopModel: effectiveModel,
    // Fork children (useExactTools) inherit the thinking config to match the
    // parent's API request prefix; the rest follow subagentThinkingConfig.
    thinkingConfig: subagentThinkingConfig(toolUseContext.options.thinkingConfig, {
      useExactTools: useExactTools === true,
      modelSupportsEffort: modelSupportsEffort(effectiveModel),
    }),
    mcpClients: mergedMcpClients,
    mcpResources: toolUseContext.options.mcpResources,
    // When the spawned agent declared a spawn allowlist via `Agent(types)`,
    // scope ITS agentDefinitions to those types so its own AgentTool calls are
    // restricted (enforced at AgentTool.tsx via allowedAgentTypes). Otherwise
    // inherit the parent's scope unchanged (no regression for wildcard agents).
    agentDefinitions: scopeChildAgentDefinitions(
      toolUseContext.options.agentDefinitions,
      declaredAllowedAgentTypes,
    ),
    // Fork children (useExactTools path) need querySource on context.options
    // for the recursive-fork guard at AgentTool.tsx call() — it checks
    // options.querySource === 'agent:builtin:fork'. This survives autocompact
    // (which rewrites messages, not context.options). Without this, the guard
    // reads undefined and only the message-scan fallback fires — which
    // autocompact defeats by replacing the fork-boilerplate message.
    ...(useExactTools && { querySource }),
  }

  // Create subagent context using shared helper
  // - Sync agents share setAppState, setResponseLength, abortController with parent
  // - Async agents are fully isolated (but with explicit unlinked abortController)
  const agentToolUseContext = createSubagentContext(toolUseContext, {
    options: agentOptions,
    agentId,
    agentType: agentDefinition.agentType,
    messages: initialMessages,
    readFileState: agentReadFileState,
    abortController: agentAbortController,
    getAppState: agentGetAppState,
    // Sync agents share these callbacks with parent
    shareSetAppState: !isAsync,
    shareSetResponseLength: true, // Both sync and async contribute to response metrics
    criticalSystemReminder_EXPERIMENTAL:
      agentDefinition.criticalSystemReminder_EXPERIMENTAL,
    // Mirror the userContext/systemContext omissions into the attachment
    // pipeline — claude_md_delta / nested_memory / git_status_delta read
    // global state and would re-inject the stripped content otherwise.
    omitClaudeMdAttachments: shouldOmitClaudeMd,
    omitMemoryIndexAttachments: shouldOmitMemoryIndexes,
    omitGitStatusAttachments: shouldOmitGitStatus,
    // No context-side twin: the commit/PR protocol only ever arrives as the
    // bash_git_instructions attachment. Passed here, not assigned afterwards,
    // so a fork of this agent (the background summary) inherits it too.
    omitGitInstructionsAttachments: shouldOmitGitInstructions,
  })

  // Preserve tool use results for subagents with viewable transcripts (in-process teammates)
  if (preserveToolUseResults) {
    agentToolUseContext.preserveToolUseResults = true
  }

  // Assigned here rather than passed through createSubagentContext's overrides
  // on purpose: those fields are copied into every nested fork, and a
  // sub-agent spawned BY a teammate must not inherit the teammate's claim on
  // the mailbox and the shared task list.
  if (isTeammateOwnLoop) {
    agentToolUseContext.isTeammateOwnLoop = true
  }

  // The rules its history already carries: the dedup set starts empty, so a
  // resumed agent would attach each again on its next matching Read.
  if (resumedHistory) {
    for (const path of extractNestedMemoryPathsFromMessages(resumedHistory)) {
      agentToolUseContext.loadedNestedMemoryPaths?.add(path)
    }
  }

  // Expose cache-safe params for background summarization (prompt cache sharing)
  if (onCacheSafeParams) {
    onCacheSafeParams({
      systemPrompt: agentSystemPrompt,
      userContext: resolvedUserContext,
      systemContext: resolvedSystemContext,
      toolUseContext: agentToolUseContext,
      forkContextMessages: initialMessages,
    })
  }

  // Record initial messages before the query loop starts, plus the agentType
  // so resume can route correctly when subagent_type is omitted. Both writes
  // are fire-and-forget — persistence failure shouldn't block the agent. A
  // resume records only what follows the history, chained to its last entry.
  void recordSidechainTranscript(
    resumedHistory ? initialMessages.slice(resumedHistory.length) : initialMessages,
    agentId,
    resumedHistory ? (resumedHistory.at(-1)?.uuid ?? null) : undefined,
  ).catch(_err =>
    logForDebugging(`Failed to record sidechain transcript: ${_err}`),
  )
  void writeAgentMetadata(agentId, {
    agentType: agentDefinition.agentType,
    ...(worktreePath && { worktreePath }),
    ...(description && { description }),
    ...(readOnly && { readOnly }),
    ...(effort && { effort }),
    toolFilter,
  }).catch(_err => logForDebugging(`Failed to write agent metadata: ${_err}`))

  // Track the last recorded message UUID for parent chain continuity
  let lastRecordedUuid: UUID | null = initialMessages.at(-1)?.uuid ?? null

  try {
    for await (const message of query({
      messages: initialMessages,
      systemPrompt: agentSystemPrompt,
      userContext: resolvedUserContext,
      systemContext: resolvedSystemContext,
      canUseTool,
      toolUseContext: agentToolUseContext,
      querySource,
      maxTurns: maxTurns ?? agentDefinition.maxTurns,
    })) {
      onQueryProgress?.()
      // Forward subagent API request starts to parent's metrics display
      // so TTFT/OTPS update during subagent execution.
      if (
        message.type === 'stream_event' &&
        message.event.type === 'message_start' &&
        message.ttftMs != null
      ) {
        toolUseContext.pushApiMetricsEntry?.(message.ttftMs)
        continue
      }

      // Yield attachment messages (e.g., structured_output), and record the
      // ones a transcript keeps (attachmentPersistence.ts): the next request
      // carries them, and a resume rebuilds that request from the sidechain.
      if (message.type === 'attachment') {
        // Handle max turns reached signal from query.ts
        if (message.attachment.type === 'max_turns_reached') {
          logForDebugging(
            `[Agent
: $
{
  agentDefinition.agentType
}
] Reached max turns limit ($
{
  message.attachment.maxTurns
}
)`,
          )
          break
        }
        if (isLoggableMessage(message)) {
          await recordSidechainTranscript([message], agentId, lastRecordedUuid).catch(err =>
            logForDebugging(`Failed to record sidechain transcript: ${err}`),
          )
          lastRecordedUuid = message.uuid
        }
        yield message
        continue
      }

      if (isRecordableMessage(message)) {
        // Record only the new message with correct parent (O(1) per message)
        await recordSidechainTranscript(
          [message],
          agentId,
          lastRecordedUuid,
        ).catch(err =>
          logForDebugging(`Failed to record sidechain transcript: ${err}`),
        )
        if (message.type !== 'progress') {
          lastRecordedUuid = message.uuid
        }
        yield message
      }
    }

    if (agentAbortController.signal.aborted) {
      throw new AbortError()
    }

    // Run callback if provided (only built-in agents have callbacks)
    if (isBuiltInAgent(agentDefinition) && agentDefinition.callback) {
      agentDefinition.callback()
    }
  } finally {
    // Clean up agent-specific MCP servers (runs on normal completion, abort, or error)
    await mcpCleanup()
    // Clean up agent's session hooks
    if (agentDefinition.hooks) {
      clearSessionHooks(rootSetAppState, agentId)
    }
    // Clean up prompt cache tracking state for this agent
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      cleanupAgentTracking(agentId)
    }
    cleanupLagMarkerKey(agentId)
    cancelKeepAlive(agentId)
    // Release cloned file state cache memory
    agentToolUseContext.readFileState.clear()
    // Release the cloned fork context messages
    initialMessages.length = 0
    // Release transcript subdir mapping
    clearAgentTranscriptSubdir(agentId)
    clearAgentPlanSlug(agentId)
    // Release this agent's todos entry. Without this, every subagent that
    // called TodoWrite leaves a key in AppState.todos forever (even after all
    // items complete, the value is [] but the key stays). Whale sessions
    // spawn hundreds of agents; each orphaned key is a small leak that adds up.
    rootSetAppState(prev => {
      if (!(agentId in prev.todos)) return prev
      const { [agentId]: _removed, ...todos } = prev.todos
      return { ...prev, todos }
    })
    // Kill any background bash tasks this agent spawned. Without this, a
    // `run_in_background` shell loop (e.g. test fixture fake-logs.sh) outlives
    // the agent as a PPID=1 zombie once the main session eventually exits.
    killShellTasksForAgent(agentId, toolUseContext.getAppState, rootSetAppState)
    /* eslint-disable @typescript-eslint/no-require-imports */
    if (feature('MONITOR_TOOL')) {
      const mcpMod =
        require('src/agent/tasks/MonitorMcpTask/MonitorMcpTask.js') as typeof import('src/agent/tasks/MonitorMcpTask/MonitorMcpTask.js')
      mcpMod.killMonitorMcpTasksForAgent(
        agentId,
        toolUseContext.getAppState,
        rootSetAppState,
      )
    }
    /* eslint-enable @typescript-eslint/no-require-imports */

    // Release the just-cleared file state cache clone (up to 25 MB per agent)
    // and other agent-scoped allocations now, instead of waiting for the next
    // allocation-driven GC. Wide subagent fan-outs (10× concurrent) can
    // otherwise leave 250 MB of clone bytes unreleased for seconds.
    // Deliberately NOT synchronous: this runs once per agent, so a fan-out of
    // 10 would queue 10 blocking full collections through the render loop.
    hintGc(false)
  }
}

/**
 * Filters out assistant messages with incomplete tool calls (tool uses without results).
 * This prevents API errors when sending messages with orphaned tool calls.
 */
export function filterIncompleteToolCalls(messages: Message[]): Message[] {
  // Build a set of tool use IDs that have results
  const toolUseIdsWithResults = new Set<string>()

  for (const message of messages) {
    if (message?.type === 'user') {
      const userMessage = message as UserMessage
      const content = userMessage.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            toolUseIdsWithResults.add(block.tool_use_id)
          }
        }
      }
    }
  }

  // Filter out assistant messages that contain tool calls without results
  return messages.filter(message => {
    if (message?.type === 'assistant') {
      const assistantMessage = message as AssistantMessage
      const content = assistantMessage.message.content
      if (Array.isArray(content)) {
        // Check if this assistant message has any tool uses without results
        const hasIncompleteToolCall = content.some(
          block =>
            block.type === 'tool_use' &&
            block.id &&
            !toolUseIdsWithResults.has(block.id),
        )
        // Exclude messages with incomplete tool calls
        return !hasIncompleteToolCall
      }
    }
    // Keep all non-assistant messages and assistant messages without tool calls
    return true
  })
}

async function getAgentSystemPrompt(
  agentDefinition: AgentDefinition,
  toolUseContext: Pick<ToolUseContext, 'options'>,
  resolvedAgentModel: string,
  additionalWorkingDirectories: string[],
  resolvedTools: readonly Tool[],
): Promise<string[]> {
  const enabledToolNames = new Set(resolvedTools.map(t => t.name))
  try {
    const agentPrompt = agentDefinition.getSystemPrompt({ toolUseContext })
    const prompts = [agentPrompt]

    return await enhanceSystemPromptWithEnvDetails(
      prompts,
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  } catch (_error) {
    return enhanceSystemPromptWithEnvDetails(
      [DEFAULT_AGENT_PROMPT],
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  }
}

/**
 * Resolve a skill name from agent frontmatter to a registered command name.
 *
 * Plugin skills are registered with namespaced names (e.g., "my-plugin:my-skill")
 * but agents reference them with bare names (e.g., "my-skill"). This function
 * tries multiple resolution strategies:
 *
 * 1. Exact match via hasCommand (name, userFacingName, aliases)
 * 2. Prefix with agent's plugin name (e.g., "my-skill" → "my-plugin:my-skill")
 * 3. Suffix match — find any command whose name ends with ":skillName"
 */
function resolveSkillName(
  skillName: string,
  allSkills: Command[],
  agentDefinition: AgentDefinition,
): string | null {
  // 1. Direct match
  if (hasCommand(skillName, allSkills)) {
    return skillName
  }

  // 2. Try prefixing with the agent's plugin name
  // Plugin agents have agentType like "pluginName:agentName"
  const pluginPrefix = agentDefinition.agentType.split(':')[0]
  if (pluginPrefix) {
    const qualifiedName = `${pluginPrefix}:${skillName}`
    if (hasCommand(qualifiedName, allSkills)) {
      return qualifiedName
    }
  }

  // 3. Suffix match — find a skill whose name ends with ":skillName"
  const suffix = `:${skillName}`
  const match = allSkills.find(cmd => cmd.name.endsWith(suffix))
  if (match) {
    return match.name
  }

  return null
}
