// The context a tool call runs with — ToolUseContext, its permission context and the small types beside them — moved out of Tool.ts.
import type {
  ElicitRequestURLParams,
  ElicitResult,
} from '@modelcontextprotocol/client'
import type { UUID } from 'crypto'
import type { Command } from 'src/commands/commands.js'
import type { ThinkingConfig } from 'src/agent/context/thinking.js'
import type { Notification } from 'src/terminal/contexts/notifications.js'
import type {
  MCPServerConnection,
  ServerResource,
} from 'src/mcp/types.js'
import type { AgentDefinitionsResult } from 'src/tools/AgentTool/loadAgentsDir.js'
import type {
  Message,
  SystemLocalCommandMessage,
  SystemMessage,
} from 'src/shared/types/message.js'
// Import permission types from centralized location to break import cycles
import type {
  AdditionalWorkingDirectory,
  PermissionDecisionReason,
  PermissionMode,
} from 'src/shared/types/permissions.js'
import type { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import type { DenialTrackingState } from 'src/permissions/denialTracking.js'
import type { SystemPrompt } from 'src/agent/systemPromptType.js'
import type { SpinnerMode } from 'src/terminal/spinner/Spinner.js'
import type { QuerySource } from 'src/agent/prompts/querySource.js'
import type { SDKStatus } from 'src/platform/entrypoints/agentSdkTypes.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import type {
  PromptRequest,
  PromptResponse,
} from 'src/shared/types/hooks.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { PermissionRule } from 'src/shared/types/permissions.js'
import type { DeepImmutable } from 'src/shared/types/utils.js'
import type { AttributionState } from 'src/vcs/git/commitAttribution.js'
import type { FileHistoryState } from 'src/shared/fs/fileHistory.js'
import type { Tools } from 'src/tools/toolContract.js'

export type ToolInputJSONSchema = {
  [x: string]: unknown
  type: 'object'
  properties?: {
    [x: string]: unknown
  }
}

export type QueryChainTracking = {
  chainId: string
  depth: number
}

export type ValidationResult =
  | { result: true }
  | {
      result: false
      message: string
      errorCode: number
      /** The deny rule that refused the call, when one did. */
      deniedBy?: PermissionRule
    }

/**
 * What `Tool.resolveInput` hands back: the input every later step sees, or why
 * there is none. `note` tells the model what the resolution changed (a Read of
 * a missing X.tsx that read X.ts); it is appended to the call's result.
 */
export type ResolvedInput<T> =
  | { ok: true; input: T; note?: string }
  /** `denied` when the permissions refused it, and not for a mistake in the input. */
  | { ok: false; message: string; denied?: true }

/** What `Tool.advise` hands back: a note about this call, and the tool it points at. */
export type ToolAdvice = {
  message: string
  /**
   * The dedicated tool the note names. When it is deferred and not loaded yet,
   * the note also says which ToolSearch call loads it.
   */
  suggests?: string
}

export type SetToolJSXFn = (
  args: {
    jsx: React.ReactNode | null
    shouldHidePromptInput: boolean
    shouldContinueAnimation?: true
    showSpinner?: boolean
    isLocalJSXCommand?: boolean
    isImmediate?: boolean
    /** Set to true to clear a local JSX command (e.g., from its onDone callback) */
    clearLocalJSX?: boolean
    /**
     * Generation token captured via `getCurrentLocalJSXGeneration()` BEFORE
     * any await. Echoed back when calling with `isLocalJSXCommand: true` so
     * the singleton store can drop stale writes whose generation has been
     * superseded by an intervening `clearLocalJSX`. Optional — non-racing
     * callers can omit it.
     */
    generation?: number
    /**
     * Release of the fullscreen lease this local-jsx dialog holds (a
     * `fullscreenLayout` command). The store hands it back in the same
     * dispatch that takes the dialog off screen, so the render that leaves the
     * alt screen never draws the dialog inline.
     */
    fullscreenLease?: () => void
  } | null,
) => void

// Import tool permission types from centralized location to break import cycles
import type {
  ToolPermissionRecord,
  ToolPermissionRulesBySource,
} from 'src/shared/types/permissions.js'

// Re-export for backwards compatibility
export type { ToolPermissionRulesBySource }

// Apply DeepImmutable to the imported type
export type ToolPermissionContext = DeepImmutable<{
  mode: PermissionMode
  additionalWorkingDirectories: Map<string, AdditionalWorkingDirectory>
  alwaysAllowRules: ToolPermissionRulesBySource
  alwaysDenyRules: ToolPermissionRulesBySource
  alwaysAskRules: ToolPermissionRulesBySource
  isBypassPermissionsModeAvailable: boolean
  isAutoModeAvailable?: boolean
  strippedDangerousRules?: ToolPermissionRulesBySource
  /** When true, permission prompts are auto-denied (e.g., background agents that can't show UI) */
  shouldAvoidPermissionPrompts?: boolean
  /** When true, automated checks (classifier, hooks) are awaited before showing the permission dialog (coordinator workers) */
  awaitAutomatedChecksBeforeDialog?: boolean
  /** Stores the permission mode before model-initiated plan mode entry, so it can be restored on exit */
  prePlanMode?: PermissionMode
}>

export const getEmptyToolPermissionContext: () => ToolPermissionContext =
  () => ({
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  })

export type CompactProgressEvent =
  | {
      type: 'hooks_start'
      hookType: 'pre_compact' | 'post_compact' | 'session_start'
    }
  | { type: 'compact_start' }
  | { type: 'compact_end' }

export type ToolUseContext = {
  options: {
    commands: Command[]
    debug: boolean
    mainLoopModel: string
    tools: Tools
    verbose: boolean
    thinkingConfig: ThinkingConfig
    mcpClients: MCPServerConnection[]
    mcpResources: Record<string, ServerResource[]>
    isNonInteractiveSession: boolean
    agentDefinitions: AgentDefinitionsResult
    maxBudgetUsd?: number
    /** Custom system prompt that replaces the default system prompt */
    customSystemPrompt?: string
    /** Additional system prompt appended after the main system prompt */
    appendSystemPrompt?: string
    /** Override querySource for analytics tracking */
    querySource?: QuerySource
    /** Optional callback to get the latest tools (e.g., after MCP servers connect mid-query) */
    refreshTools?: () => Tools
    /**
     * A Patch in this context applies all or nothing, as under
     * CLAUDIN_PATCH_ALL_OR_NOTHING: the auto-dream's, whose private delete is
     * only sound beside the write of the memory it was merged into.
     */
    patchAllOrNothing?: boolean
  }
  abortController: AbortController
  readFileState: FileStateCache
  getAppState(): AppState
  setAppState(f: (prev: AppState) => AppState): void
  /**
   * Always-shared setAppState for session-scoped infrastructure (background
   * tasks, session hooks). Unlike setAppState, which is no-op for async agents
   * (see createSubagentContext), this always reaches the root store so agents
   * at any nesting depth can register/clean up infrastructure that outlives
   * a single turn. Only set by createSubagentContext; main-thread contexts
   * fall back to setAppState.
   */
  setAppStateForTasks?: (f: (prev: AppState) => AppState) => void
  /**
   * Optional handler for URL elicitations triggered by tool call errors (-32042).
   * In print/SDK mode, this delegates to structuredIO.handleElicitation.
   * In REPL mode, this is undefined and the queue-based UI path is used.
   */
  handleElicitation?: (
    serverName: string,
    params: ElicitRequestURLParams,
    signal: AbortSignal,
  ) => Promise<ElicitResult>
  setToolJSX?: SetToolJSXFn
  addNotification?: (notif: Notification) => void
  /** Append a UI-only system message to the REPL message list. Stripped at the
   *  normalizeMessagesForAPI boundary — the Exclude<> makes that type-enforced. */
  appendSystemMessage?: (
    msg: Exclude<SystemMessage, SystemLocalCommandMessage>,
  ) => void
  /** Send an OS-level notification (iTerm2, Kitty, Ghostty, bell, etc.) */
  sendOSNotification?: (opts: {
    message: string
    notificationType: string
  }) => void
  nestedMemoryAttachmentTriggers?: Set<string>
  /**
   * CLAUDE.md paths already injected as nested_memory attachments this
   * session. Dedup for memoryFilesToAttachments — readFileState is an LRU
   * that evicts entries in busy sessions, so its .has() check alone can
   * re-inject the same CLAUDE.md dozens of times.
   */
  loadedNestedMemoryPaths?: Set<string>
  dynamicSkillDirTriggers?: Set<string>
  userModified?: boolean
  setInProgressToolUseIDs: (f: (prev: Set<string>) => Set<string>) => void
  /** Only wired in interactive (REPL) contexts; SDK/QueryEngine don't set this. */
  setHasInterruptibleToolInProgress?: (v: boolean) => void
  setResponseLength: (f: (prev: number) => number) => void
  /** Ant-only: push a new API metrics entry for OTPS tracking.
   *  Called by subagent streaming when a new API request starts. */
  pushApiMetricsEntry?: (ttftMs: number) => void
  setStreamMode?: (mode: SpinnerMode) => void
  onCompactProgress?: (event: CompactProgressEvent) => void
  setSDKStatus?: (status: SDKStatus) => void
  openMessageSelector?: () => void
  updateFileHistoryState: (
    updater: (prev: FileHistoryState) => FileHistoryState,
  ) => void
  updateAttributionState: (
    updater: (prev: AttributionState) => AttributionState,
  ) => void
  setConversationId?: (id: UUID) => void
  agentId?: AgentId // Only set for subagents; use getSessionId() for session ID. Hooks use this to distinguish subagent calls.
  agentType?: string // Subagent type name. For the main thread's --agent type, hooks fall back to getMainThreadAgentType().
  /** Subagent-only: honor AgentDefinition.omitClaudeMd in the attachment
   * pipeline. runAgent strips claudeMd from the subagent's userContext, but
   * claude_md_delta / nested_memory read global state and
   * would re-inject it every turn without this flag. */
  omitClaudeMdAttachments?: boolean
  /** Subagent-only: honor AgentDefinition.omitMemoryIndexes — the
   * claude_md_delta producer drops the AutoMem/TeamMem index files from the
   * body it announces. */
  omitMemoryIndexAttachments?: boolean
  /** Subagent-only: honor AgentDefinition.omitGitStatus in the attachment
   * pipeline — suppresses git_status_delta for the same reason. */
  omitGitStatusAttachments?: boolean
  /** Subagent-only: honor AgentDefinition.omitGitInstructions — suppresses
   * bash_git_instructions for an agent that never commits. Set by runAgent
   * only while CLAUDIN_LEAN_GIT_INSTRUCTIONS is on. */
  omitGitInstructionsAttachments?: boolean
  /** When true, canUseTool must always be called even when hooks auto-approve.
   *  Used by speculation for overlay file path rewriting. */
  requireCanUseTool?: boolean
  messages: Message[]
  /**
   * Every tool call of the response this one belongs to, in the order the
   * model wrote them. runTools sets it on the context each call runs with and
   * never on the one it hands back, so it cannot outlive the response. For
   * `advise`: `messages` stops before this response, so this is the only view
   * of the calls after this one (a memory file and its index line, written
   * side by side — memoryFormatGuard.ts).
   */
  responseToolUses?: ReadonlyArray<{ id: string; name: string; input: unknown }>
  /**
   * Set only on the context the permission step of one call gets, when a
   * PreToolUse hook replaced the input without deciding (a passthrough
   * `updatedInput`): the input the agent sent, and the hook that rewrote it.
   * Attribution, not trust — what is judged and run is still the rewrite; the
   * classifier action and the denial name the hook so neither the classifier
   * nor the model blames the agent for a command it never wrote.
   */
  hookInputRewrite?: { originalInput: Record<string, unknown>; hookName: string }
  fileReadingLimits?: {
    maxTokens?: number
    maxSizeBytes?: number
  }
  toolDecisions?: Map<string, ToolPermissionRecord>
  queryTracking?: QueryChainTracking
  /** Callback factory for requesting interactive prompts from the user.
   * Returns a prompt callback bound to the given source name.
   * Only available in interactive (REPL) contexts. */
  requestPrompt?: (
    sourceName: string,
    toolInputSummary?: string | null,
  ) => (request: PromptRequest) => Promise<PromptResponse>
  toolUseId?: string
  /**
   * Why the permission step allowed this call, on the context `call()` gets.
   * The commands a call carries (`then`, Git's `checks`) trust it only where
   * it judged them — the auto-mode classifier read them, or a mode allowed
   * the call as it would allow them as Bash calls — and are judged on their
   * own otherwise (editThen.ts).
   */
  permissionDecisionReason?: PermissionDecisionReason
  /**
   * The call that failed earlier in this response, when one did
   * (responseChain.ts). The commands this call carries do not run after it,
   * as a Bash call of their own in the same response would not.
   */
  responseFailure?: string
  criticalSystemReminder_EXPERIMENTAL?: string
  /** When true, preserve toolUseResult on messages even for subagents.
   * Used by in-process teammates whose transcripts are viewable by the user. */
  preserveToolUseResults?: boolean
  /** True only on an in-process teammate's OWN agent loop — not on any
   * sub-agent that loop spawns. Set post-hoc by runAgent (never through
   * SubagentContextOverrides, whose fields ARE inherited by nested forks), so
   * createSubagentContext cannot copy it forward.
   *
   * A teammate reaches runAgent like any sub-agent and therefore has an
   * agentId, but it owns the session-scoped state a sub-agent must not touch:
   * the file-backed mailbox and the shared task list. AsyncLocalStorage
   * propagates into the agents it spawns, so identity cannot tell the two
   * apart — this field is the discriminator. See ownsSessionScopedState in
   * src/agent/attachments/threadOwnership.ts. */
  isTeammateOwnLoop?: boolean
  /** Local denial tracking state for async subagents whose setAppState is a
   *  no-op. Without this, the denial counter never accumulates and the
   *  fallback-to-prompting threshold is never reached. Mutable — the
   *  permissions code updates it in place. */
  localDenialTracking?: DenialTrackingState
  /**
   * Parent's rendered system prompt bytes, frozen at turn start.
   * Used by fork subagents to share the parent's prompt cache — re-calling
   * getSystemPrompt() at fork-spawn time can diverge (GrowthBook cold→warm)
   * and bust the cache. See forkSubagent.ts.
   */
  renderedSystemPrompt?: SystemPrompt
}
