import type {
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type {
  ElicitRequestURLParams,
  ElicitResult,
} from '@modelcontextprotocol/client'
import type { UUID } from 'crypto'
import type { z } from 'zod/v4'
import type { Command } from 'src/commands/commands.js'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import {
  getCached,
  isCacheDisabled,
  isCacheableTool,
  setCached,
} from 'src/agent/tools/toolResultCache.js'
import { logError } from 'src/shared/log.js'
import type { ThinkingConfig } from 'src/agent/context/thinking.js'

export type ToolInputJSONSchema = {
  [x: string]: unknown
  type: 'object'
  properties?: {
    [x: string]: unknown
  }
}

import type { Notification } from 'src/terminal/contexts/notifications.js'
import type {
  MCPServerConnection,
  ServerResource,
} from 'src/mcp/types.js'
import type {
  AgentDefinition,
  AgentDefinitionsResult,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  ProgressMessage,
  SystemLocalCommandMessage,
  SystemMessage,
  UserMessage,
} from 'src/shared/types/message.js'
// Import permission types from centralized location to break import cycles
// Import PermissionResult from centralized location to break import cycles
import type {
  AdditionalWorkingDirectory,
  PermissionMode,
  PermissionResult,
} from 'src/shared/types/permissions.js'
// Import tool progress types from centralized location to break import cycles
import type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  SkillToolProgress,
  TaskOutputProgress,
  ToolProgressData,
  WebSearchProgress,
} from 'src/shared/types/tools.js'
import type { FileStateCache } from 'src/shared/fs/fileStateCache.js'
import type { DenialTrackingState } from 'src/permissions/denialTracking.js'
import type { SystemPrompt } from 'src/agent/systemPromptType.js'

// Re-export progress types for backwards compatibility
export type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  SkillToolProgress,
  TaskOutputProgress,
  WebSearchProgress,
}

import type { SpinnerMode } from 'src/terminal/spinner/Spinner.js'
import type { QuerySource } from 'src/agent/prompts/querySource.js'
import type { SDKStatus } from 'src/platform/entrypoints/agentSdkTypes.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import type {
  HookProgress,
  PromptRequest,
  PromptResponse,
} from 'src/shared/types/hooks.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { DeepImmutable } from 'src/shared/types/utils.js'
import type { AttributionState } from 'src/vcs/git/commitAttribution.js'
import type { FileHistoryState } from 'src/shared/fs/fileHistory.js'
import type { Theme, ThemeName } from 'src/terminal/theme/theme.js'
import type { ToolRowIcons } from 'src/agent/ui/messages/toolRowIcons.js'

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
    }

/** What `Tool.resolveInput` hands back: the input every later step sees, or why there is none. */
export type ResolvedInput<T> = { ok: true; input: T } | { ok: false; message: string }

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

// Re-export ToolProgressData from centralized location
export type { ToolProgressData }

export type Progress = ToolProgressData | HookProgress

export type ToolProgress<P extends ToolProgressData> = {
  toolUseID: string
  data: P
}

export function filterToolProgressMessages(
  progressMessagesForMessage: ProgressMessage[],
): ProgressMessage<ToolProgressData>[] {
  return progressMessagesForMessage.filter(
    (msg): msg is ProgressMessage<ToolProgressData> =>
      msg.data?.type !== 'hook_progress',
  )
}

export type ToolResult<T> = {
  data: T
  newMessages?: (
    | UserMessage
    | AssistantMessage
    | AttachmentMessage
    | SystemMessage
  )[]
  // contextModifier is only honored for tools that aren't concurrency safe.
  contextModifier?: (context: ToolUseContext) => ToolUseContext
  /** MCP protocol metadata (structuredContent, _meta) to pass through to SDK consumers */
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  /** When true, wrapCallWithCache must not store this result in the local
   * tool-result cache. Set it ONLY on results whose validity depends on a
   * specific prior tool_result staying intact in the transcript — e.g.
   * Read's file_unchanged dedup stub, which is only honest while the
   * earlier Read's tool_result is visible. Replaying such a result from
   * cache would bypass the freshness checks that live inside call()
   * (Read's server-clearing / client-clipping stand-downs) for the TTL
   * window. Do NOT set it broadly "to be safe": results that are a pure
   * function of tool input + disk state are exactly what the cache exists
   * for, and a blanket opt-out silently kills its value. */
  noResultCache?: boolean
  /**
   * For a call its tool split into hookUnits: each unit call it ran and
   * showed, with what that call alone returned — or the error it failed
   * with. PostToolUse runs once per output and PostToolUseFailure once per
   * error, in place of the one run on the call (toolHooks.ts). A unit that
   * was not shown is not listed.
   */
  unitResults?: HookUnitResult[]
}

/**
 * The unit calls a call stands for when it does the work of several calls of
 * its tool — the batch Read, one per file (and symbol). To every hook the call
 * IS those calls: each hook runs once per unit, with that unit's input, and
 * never with the call's own (toolHooks.ts, replHooks.ts).
 */
export type HookUnits = {
  /** The input each unit call would carry, as a hook sees it (backfilled). */
  readonly inputs: readonly Record<string, unknown>[]
  /** How a message names unit `index` — its file, say. */
  label(index: number): string
  /**
   * The call's input with the hooks' updatedInput folded back in:
   * `updated[i]` replaces unit i, `undefined` leaves it as it is. A change the
   * call cannot carry for one unit alone comes back as the reason instead.
   */
  merge(
    updated: readonly (Record<string, unknown> | undefined)[],
  ): { input: Record<string, unknown> } | { refusal: string }
}

/** One unit call as its tool ran it, for the hooks that run after it. */
export type HookUnitResult =
  | { input: Record<string, unknown>; output: unknown }
  | { input: Record<string, unknown>; error: unknown }

export type ToolCallProgress<P extends ToolProgressData = ToolProgressData> = (
  progress: ToolProgress<P>,
) => void

// Type for any schema that outputs an object with string keys
export type AnyObject = z.ZodType<{ [key: string]: unknown }>

/**
 * Checks if a tool matches the given name (primary name or alias).
 */
export function toolMatchesName(
  tool: { name: string; aliases?: string[] },
  name: string,
): boolean {
  return tool.name === name || (tool.aliases?.includes(name) ?? false)
}

/**
 * Finds a tool by name or alias from a list of tools.
 */
export function findToolByName(tools: Tools, name: string): Tool | undefined {
  return tools.find(t => toolMatchesName(t, name))
}

export type Tool<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = {
  /**
   * Optional aliases for backwards compatibility when a tool is renamed.
   * The tool can be looked up by any of these names in addition to its primary name.
   */
  aliases?: string[]
  /**
   * One-line capability phrase used by ToolSearch for keyword matching.
   * Helps the model find this tool via keyword search when it's deferred.
   * 3–10 words, no trailing period.
   * Prefer terms not already in the tool name (e.g. 'jupyter' for NotebookEdit).
   */
  searchHint?: string
  call(
    args: z.infer<Input>,
    context: ToolUseContext,
    canUseTool: CanUseToolFn,
    parentMessage: AssistantMessage,
    onProgress?: ToolCallProgress<P>,
  ): Promise<ToolResult<Output>>
  /**
   * Per-call opt-out from the local tool-result cache, consulted BEFORE the
   * lookup. `noResultCache` is not a substitute: it can only refuse to STORE
   * the result call() just produced, and cannot stop an entry left by an
   * EARLIER call from short-circuiting call() on replay. A tool whose result
   * depends on state that only call() inspects (transcript shape, prior
   * tool_results) needs this hook to keep that decision reachable.
   *
   * Only consulted for tools isCacheableTool() accepts — a silent no-op
   * anywhere else. Must be cheap and side-effect free; a throw is caught and
   * logged, and falls back to ordinary cache behavior.
   */
  bypassResultCache?(args: z.infer<Input>, context: ToolUseContext): boolean
  /**
   * Side effects a cache HIT must still perform, run instead of call() when
   * the local tool-result cache answers. A hit short-circuits call() entirely,
   * so a tool whose call() writes per-context state — not just the result it
   * returns — silently stops writing it for the whole TTL, and only that state
   * is missing: the model gets the same bytes either way, so nothing looks
   * wrong until something else reads the state. Read is the case that bit:
   * its call() records the file in readFileState, and a replayed body left the
   * read-before-edit gate believing the file had never been read.
   *
   * Same contract as bypassResultCache: only consulted for cacheable tools,
   * must be cheap, and a throw is caught and logged rather than failing the
   * call — a hit that cannot re-seed still returns the cached result.
   */
  onCacheHit?(args: z.infer<Input>, context: ToolUseContext, data: Output): void
  description(
    input: z.infer<Input>,
    options: {
      isNonInteractiveSession: boolean
      toolPermissionContext: ToolPermissionContext
      tools: Tools
    },
  ): Promise<string>
  readonly inputSchema: Input
  // Type for MCP tools that can specify their input schema directly in JSON Schema format
  // rather than converting from Zod schema
  readonly inputJSONSchema?: ToolInputJSONSchema
  // Optional because of TungstenTool, the one tool that never defined it — and
  // that tool was a `= null` stub this fork never received. Nothing needs it
  // optional any more, but making it required touches every tool plus the
  // type-safety pass it unblocks, so it stays its own change.
  outputSchema?: z.ZodType<unknown>
  inputsEquivalent?(a: z.infer<Input>, b: z.infer<Input>): boolean
  isConcurrencySafe(input: z.infer<Input>): boolean
  isEnabled(): boolean
  isReadOnly(input: z.infer<Input>): boolean
  /** Defaults to false. Only set when the tool performs irreversible operations (delete, overwrite, send). */
  isDestructive?(input: z.infer<Input>): boolean
  /**
   * Whether a call may change files on disk while it runs; the tool loop then
   * claims for the call what a read file became (agent/attachments/ownWrites.ts).
   * Defaults to `!isReadOnly(input)`. Set it on a tool that is read-only for
   * permissions yet runs work that writes: Agent, whose sub-agent edits.
   */
  mayChangeFiles?(input: z.infer<Input>): boolean
  /**
   * What should happen when the user submits a new message while this tool
   * is running.
   *
   * - `'cancel'` — stop the tool and discard its result
   * - `'block'`  — keep running; the new message waits
   *
   * Defaults to `'block'` when not implemented.
   */
  interruptBehavior?(): 'cancel' | 'block'
  /**
   * Returns information about whether this tool use is a search or read operation
   * that should be collapsed into a condensed display in the UI. Examples include
   * file searching (Grep, Glob), file reading (Read), and bash commands like find,
   * grep, wc, etc.
   *
   * Returns an object indicating whether the operation is a search or read operation:
   * - `isSearch: true` for search operations (grep, find, glob patterns)
   * - `isRead: true` for read operations (cat, head, tail, file read)
   * - `isList: true` for directory-listing operations (ls, tree, du)
   * - All can be false if the operation shouldn't be collapsed
   */
  isSearchOrReadCommand?(input: z.infer<Input>): {
    isSearch: boolean
    isRead: boolean
    isList?: boolean
  }
  isOpenWorld?(input: z.infer<Input>): boolean
  requiresUserInteraction?(): boolean
  isMcp?: boolean
  isLsp?: boolean
  /**
   * When true, this tool is deferred (sent with defer_loading: true) and requires
   * ToolSearch to be used before it can be called.
   */
  readonly shouldDefer?: boolean
  /**
   * How to call this deferred tool without loading its schema, written as the
   * call itself (`TaskList({})`, `TaskGet({"taskId": "<id>"})`). Only for a
   * tool whose common call fits on that line: the API takes a tool_use for a
   * deferred tool that was never loaded, and the input is checked here, so the
   * line is enough. A parameter the line leaves out still validates, but the
   * model loads the schema to learn it. Under `CLAUDIN_DEFERRED_CALL_FORMS` it
   * is listed beside the tool's name (ToolSearchTool/prompt.ts,
   * `formatDeferredToolLine`). A tool with several common calls lists each,
   * joined with ` · ` (Refactor's file move, declaration move and rename).
   */
  readonly callForm?: string | readonly string[]
  /**
   * When true, this tool is never deferred — its full schema appears in the
   * initial prompt even when ToolSearch is enabled. For MCP tools, set via
   * `_meta['anthropic/alwaysLoad']`. Use for tools the model must see on
   * turn 1 without a ToolSearch round-trip.
   */
  readonly alwaysLoad?: boolean
  /**
   * When true, this tool's results are disposable once they age out of the
   * working set: the server-side `clear_tool_uses` context edit (retain
   * cache profile, `src/agent/cache/anthropic/apiMicrocompact.ts`) may wipe
   * them to relieve context. Set it on read-only, re-runnable tools whose
   * output can be regenerated (file reads, searches, builds, test runs).
   * Leave it unset on tools whose result is the only record of a mutation
   * (Edit/Write/Patch) or a sub-agent's report — those must survive.
   * The list sent to the API is derived from the tool pool, so a new tool
   * opts in here instead of in a hand-maintained constant.
   */
  readonly clearableResult?: boolean
  /**
   * Input fields whose bytes may be replaced by a stub once the call has aged
   * out of the working set — the client-side twin of `clear_tool_inputs`,
   * applied at the wire by `applyStableInputStubs`
   * (`src/agent/compact/stableStubState/applyInputStubs.ts`) when the relief
   * policy clips the call. Name the fields that carry a BODY the model wrote
   * and never needs to re-read (a patch, a file's content, a sub-agent brief):
   * the file the edit produced is on disk, and the result block stays intact.
   * Leave it unset when the input is a small parameter set — a stub would not
   * save anything and only replaces real bytes.
   */
  readonly clearableInputFields?: readonly string[]
  /**
   * For MCP tools: the server and tool names as received from the MCP server (unnormalized).
   * Present on all MCP tools regardless of whether `name` is prefixed (mcp__server__tool)
   * or unprefixed (CLAUDE_AGENT_SDK_MCP_NO_PREFIX mode).
   */
  mcpInfo?: { serverName: string; toolName: string }
  readonly name: string
  /**
   * Maximum size in characters for tool result before it gets persisted to disk.
   * When exceeded, the result is saved to a file and Claude receives a preview
   * with the file path instead of the full content.
   *
   * Set to Infinity for tools whose output must never be persisted (e.g. Read,
   * where persisting creates a circular Read→file→Read loop and the tool
   * already self-bounds via its own limits).
   */
  maxResultSizeChars: number

  /**
   * Called on copies of tool_use input before observers see it (SDK stream,
   * transcript, canUseTool, PreToolUse/PostToolUse hooks). Mutate in place
   * to add legacy/derived fields. Must be idempotent. The original API-bound
   * input is never mutated (preserves prompt cache). Not re-applied when a
   * hook/permission returns a fresh updatedInput — those own their shape.
   */
  backfillObservableInput?(input: Record<string, unknown>): void

  /**
   * Resolves a reference in the input to what will actually run, before
   * anything else looks at it: validateInput, the PreToolUse hooks, the
   * auto-mode classifier, the permission prompt and call() all receive the
   * resolved input, while the transcript keeps what the model sent (the
   * cached prefix depends on it). Patch and Edit resolve their `then`
   * commands here. A refusal is reported the way a failed
   * validateInput is. It may be async: a Read's globs are expanded on disk
   * (FileReadTool/readGlobs.ts) so that every step after it sees real files.
   */
  resolveInput?(
    input: z.infer<Input>,
    context: ToolUseContext,
  ):
    | ResolvedInput<z.infer<Input>>
    | Promise<ResolvedInput<z.infer<Input>>>

  /**
   * Determines if this tool is allowed to run with this input in the current context.
   * It informs the model of why the tool use failed, and does not directly display any UI.
   * @param input
   * @param context
   */
  validateInput?(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<ValidationResult>

  /**
   * A note about this call for the model, appended to its result — success or
   * error — as a reminder. Bash uses it to name a dedicated tool that does a
   * command's job better, where it used to refuse the command. Asked exactly
   * once per call, after permission and just before `call()`, so an answer that
   * spends state (a one-shot memo) is spent once; a throw is logged and reads
   * as no advice. It may answer with a Promise — Refactor's move notes count
   * importers with ripgrep — and the loop awaits it before the call; a
   * rejection reads as no advice too.
   */
  advise?(input: z.infer<Input>, context: ToolUseContext): ToolAdvice | null | Promise<ToolAdvice | null>

  /**
   * Determines if the user is asked for permission. Only called after validateInput() passes.
   * General permission logic is in permissions.ts. This method contains tool-specific logic.
   * @param input
   * @param context
   */
  checkPermissions(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<PermissionResult>

  // Optional method for tools that operate on a file path
  getPath?(input: z.infer<Input>): string

  /**
   * Prepare a matcher for hook `if` conditions (permission-rule patterns like
   * "git *" from "Bash(git *)"). Called once per hook-input pair; any
   * expensive parsing happens here. Returns a closure that is called per
   * hook pattern. If not implemented, only tool-name-level matching works.
   */
  preparePermissionMatcher?(
    input: z.infer<Input>,
  ): Promise<(pattern: string) => boolean>

  /**
   * The unit calls this call stands for (HookUnits), or undefined for an
   * ordinary call, which hooks see as it is. Takes the call's input as the
   * model sent it; the units it returns are already backfilled.
   */
  hookUnits?(input: z.infer<Input>): HookUnits | undefined

  prompt(options: {
    getToolPermissionContext: () => Promise<ToolPermissionContext>
    tools: Tools
    agents: AgentDefinition[]
    allowedAgentTypes?: string[]
  }): Promise<string>
  userFacingName(input: Partial<z.infer<Input>> | undefined): string
  userFacingNameBackgroundColor?(
    input: Partial<z.infer<Input>> | undefined,
  ): keyof Theme | undefined
  /**
   * Transparent wrappers (e.g. REPL) delegate all rendering to their progress
   * handler, which emits native-looking blocks for each inner tool call.
   * The wrapper itself shows nothing.
   */
  isTransparentWrapper?(): boolean
  /**
   * Returns a short string summary of this tool use for display in compact views.
   * @param input The tool input
   * @returns A short string summary, or null to not display
   */
  getToolUseSummary?(input: Partial<z.infer<Input>> | undefined): string | null
  /**
   * Returns a human-readable present-tense activity description for spinner display.
   * Example: "Reading src/foo.ts", "Running bun test", "Searching for pattern"
   * @param input The tool input
   * @returns Activity description string, or null to fall back to tool name
   */
  getActivityDescription?(
    input: Partial<z.infer<Input>> | undefined,
  ): string | null
  /**
   * Returns a compact representation of this tool use for the auto-mode
   * security classifier. Examples: `ls -la` for Bash, `/tmp/x: new content`
   * for Edit. Return '' to skip this tool in the classifier transcript
   * (e.g. tools with no security relevance). May return an object to avoid
   * double-encoding when the caller JSON-wraps the value.
   */
  toAutoClassifierInput(input: z.infer<Input>): unknown
  mapToolResultToToolResultBlockParam(
    content: Output,
    toolUseID: string,
  ): ToolResultBlockParam
  /**
   * Optional. When omitted, the tool result renders nothing (same as returning
   * null). Omit for tools whose results are surfaced elsewhere (e.g., TodoWrite
   * updates the todo panel, not the transcript).
   */
  renderToolResultMessage?(
    content: Output,
    progressMessagesForMessage: ProgressMessage<P>[],
    options: {
      style?: 'condensed'
      theme: ThemeName
      tools: Tools
      verbose: boolean
      isTranscriptMode?: boolean
      isBriefOnly?: boolean
      /** Original tool_use input, when available. Useful for compact result
       * summaries that reference what was requested (e.g. "Sent to #foo"). */
      input?: unknown
    },
  ): React.ReactNode
  /**
   * Flattened text of what renderToolResultMessage shows IN TRANSCRIPT
   * MODE (verbose=true, isTranscriptMode=true). For transcript search
   * indexing: the index counts occurrences in this string, the highlight
   * overlay scans the actual screen buffer. For count ≡ highlight, this
   * must return the text that ends up visible — not the model-facing
   * serialization from mapToolResultToToolResultBlockParam (which adds
   * system-reminders, persisted-output wrappers).
   *
   * Chrome can be skipped (under-count is fine). "Found 3 files in 12ms"
   * isn't worth indexing. Phantoms are not fine — text that's claimed
   * here but doesn't render is a count≠highlight bug.
   *
   * Optional: omitted → field-name heuristic in transcriptSearch.ts.
   * Drift caught by test/utils/transcriptSearch.renderFidelity.test.tsx
   * which renders sample outputs and flags text that's indexed-but-not-
   * rendered (phantom) or rendered-but-not-indexed (under-count warning).
   */
  extractSearchText?(out: Output): string
  /**
   * Render the tool use message. Note that `input` is partial because we render
   * the message as soon as possible, possibly before tool parameters have fully
   * streamed in.
   */
  renderToolUseMessage(
    input: Partial<z.infer<Input>>,
    options: { theme: ThemeName; verbose: boolean; commands?: Command[] },
  ): React.ReactNode
  /**
   * Returns true when the non-verbose rendering of this output is truncated
   * (i.e., clicking to expand would reveal more content). Gates
   * click-to-expand in fullscreen — only messages where verbose actually
   * shows more get a hover/click affordance. Unset means never truncated.
   */
  isResultTruncated?(output: Output): boolean
  /**
   * Renders an optional tag to display after the tool use message.
   * Used for additional metadata like timeout, model, resume ID, etc.
   * Returns null to not display anything.
   */
  renderToolUseTag?(input: Partial<z.infer<Input>>): React.ReactNode
  /**
   * Optional. When omitted, no progress UI is shown while the tool runs.
   */
  renderToolUseProgressMessage?(
    progressMessagesForMessage: ProgressMessage<P>[],
    options: {
      tools: Tools
      verbose: boolean
      terminalSize?: { columns: number; rows: number }
      inProgressToolCallCount?: number
      isTranscriptMode?: boolean
    },
  ): React.ReactNode
  renderToolUseQueuedMessage?(): React.ReactNode
  /**
   * Optional. When omitted, falls back to <FallbackToolUseRejectedMessage />.
   * Only define this for tools that need custom rejection UI (e.g., file edits
   * that show the rejected diff).
   */
  renderToolUseRejectedMessage?(
    input: z.infer<Input>,
    options: {
      columns: number
      messages: Message[]
      style?: 'condensed'
      theme: ThemeName
      tools: Tools
      verbose: boolean
      progressMessagesForMessage: ProgressMessage<P>[]
      isTranscriptMode?: boolean
    },
  ): React.ReactNode
  /**
   * Optional. When omitted, falls back to <FallbackToolUseErrorMessage />.
   * Only define this for tools that need custom error UI (e.g., search tools
   * that show "File not found" instead of the raw error).
   */
  renderToolUseErrorMessage?(
    result: ToolResultBlockParam['content'],
    options: {
      progressMessagesForMessage: ProgressMessage<P>[]
      tools: Tools
      verbose: boolean
      isTranscriptMode?: boolean
    },
  ): React.ReactNode

  /**
   * Renders multiple parallel instances of this tool as a group.
   * @returns React node to render, or null to fall back to individual rendering
   */
  /**
   * Renders multiple tool uses as a group (non-verbose mode only).
   * In verbose mode, individual tool uses render at their original positions.
   * @returns React node to render, or null to fall back to individual rendering
   */
  renderGroupedToolUse?(
    toolUses: Array<{
      param: ToolUseBlockParam
      isResolved: boolean
      isError: boolean
      isInProgress: boolean
      progressMessages: ProgressMessage<P>[]
      result?: {
        param: ToolResultBlockParam
        output: unknown
      }
    }>,
    options: {
      shouldAnimate: boolean
      tools: Tools
      // The icons this tool's row shows for an input, as a single row shows
      // them; empty without a Nerd Font.
      rowIcons: (input: unknown) => ToolRowIcons
    },
  ): React.ReactNode | null
}

/**
 * A collection of tools. Use this type instead of `Tool[]` to make it easier
 * to track where tool sets are assembled, passed, and filtered across the codebase.
 */
export type Tools = readonly Tool[]

/**
 * Methods that `buildTool` supplies a default for. A `ToolDef` may omit these;
 * the resulting `Tool` always has them.
 */
export type DefaultableToolKeys =
  | 'isEnabled'
  | 'isConcurrencySafe'
  | 'isReadOnly'
  | 'isDestructive'
  | 'checkPermissions'
  | 'toAutoClassifierInput'
  | 'userFacingName'

/**
 * Tool definition accepted by `buildTool`. Same shape as `Tool` but with the
 * defaultable methods optional — `buildTool` fills them in so callers always
 * see a complete `Tool`.
 */
export type ToolDef<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = Omit<Tool<Input, Output, P>, DefaultableToolKeys> &
  Partial<Pick<Tool<Input, Output, P>, DefaultableToolKeys>>

/**
 * Type-level spread mirroring `{ ...TOOL_DEFAULTS, ...def }`. For each
 * defaultable key: if D provides it (required), D's type wins; if D omits
 * it or has it optional (inherited from Partial<> in the constraint), the
 * default fills in. All other keys come from D verbatim — preserving arity,
 * optional presence, and literal types exactly as `satisfies Tool` did.
 */
export type BuiltTool<D> = Omit<D, DefaultableToolKeys> & {
  [K in DefaultableToolKeys]-?: K extends keyof D
    ? undefined extends D[K]
      ? ToolDefaults[K]
      : D[K]
    : ToolDefaults[K]
}

/**
 * Build a complete `Tool` from a partial definition, filling in safe defaults
 * for the commonly-stubbed methods. All tool exports should go through this so
 * that defaults live in one place and callers never need `?.() ?? default`.
 *
 * Defaults (fail-closed where it matters):
 * - `isEnabled` → `true`
 * - `isConcurrencySafe` → `false` (assume not safe)
 * - `isReadOnly` → `false` (assume writes)
 * - `isDestructive` → `false`
 * - `checkPermissions` → `{ behavior: 'allow', updatedInput }` (defer to general permission system)
 * - `toAutoClassifierInput` → `''` (skip classifier — security-relevant tools must override)
 * - `userFacingName` → `name`
 */
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: (_input?: unknown) => false,
  isReadOnly: (_input?: unknown) => false,
  isDestructive: (_input?: unknown) => false,
  checkPermissions: (
    input: { [key: string]: unknown },
    _ctx?: ToolUseContext,
  ): Promise<PermissionResult> =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: (_input?: unknown) => '',
  userFacingName: (_input?: unknown) => '',
}

// The defaults type is the ACTUAL shape of TOOL_DEFAULTS (optional params so
// both 0-arg and full-arg call sites type-check — stubs varied in arity and
// tests relied on that), not the interface's strict signatures.
export type ToolDefaults = typeof TOOL_DEFAULTS

// D infers the concrete object-literal type from the call site. The
// constraint provides contextual typing for method parameters; `any` in
// constraint position is structural and never leaks into the return type.
// BuiltTool<D> mirrors runtime `{...TOOL_DEFAULTS, ...def}` at the type level.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyToolDef = ToolDef<any, any, any>

export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  // The runtime spread is straightforward; the `as` bridges the gap between
  // the structural-any constraint and the precise BuiltTool<D> return. The
  // type semantics are proven by the 0-error typecheck across all 60+ tools.
  const wrappedDef =
    isCacheableTool(def.name) && def.call
      ? {
          ...def,
          call: wrapCallWithCache(
            def.name,
            def.call.bind(def),
            def.bypassResultCache?.bind(def),
            def.onCacheHit?.bind(def),
          ),
        }
      : def
  return {
    ...TOOL_DEFAULTS,
    userFacingName: () => def.name,
    ...wrappedDef,
  } as BuiltTool<D>
}

/**
 * Wraps a tool.call with the local result cache. Bypasses on:
 *   - CLAUDIN_DISABLE_TOOL_RESULT_CACHE=1 (env opt-out)
 *   - the tool's own bypassResultCache(input, context) predicate
 *   - newMessages or contextModifier present (declared side effects)
 *   - noResultCache on the result (transcript-dependent validity)
 * Hit replay returns a fresh ToolResult with the cached data + mcpMeta;
 * tool_use_id is reapplied at the mapToolResultToToolResultBlockParam
 * call site, so byte-identity rules per-provider are unchanged.
 *
 * CRITICAL for tool authors: a cache hit short-circuits BEFORE call(), so
 * any freshness/validity logic INSIDE call() is silently skipped on replay
 * for the TTL window. If a result's honesty depends on transcript state
 * (e.g. a dedup stub pointing at an earlier tool_result that clipping or
 * server clearing can wipe), return it with noResultCache: true — testing
 * with the cache disabled will not surface this bypass.
 *
 * noResultCache alone is NOT enough when the validity logic must run on a
 * LATER call than the one that produced the cacheable result: the entry to
 * suppress belongs to an earlier, perfectly cacheable call. That is what
 * bypassResultCache is for — it runs before the lookup, so call() stays
 * reachable, and it also suppresses the store so a bypassing call leaves no
 * entry behind for the next one.
 *
 * A bypass does NOT delete or refresh the entry already sitting in the cache;
 * it steps around it. Once the tool stops bypassing — the condition cleared, or
 * the per-context state the predicate keys on was lost — that older entry is
 * live again until its TTL expires. A tool whose staleness matters beyond the
 * TTL must invalidate explicitly (invalidateForPath) rather than lean on this.
 */
function wrapCallWithCache<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Fn extends (...args: any[]) => Promise<ToolResult<unknown>>,
>(
  toolName: string,
  origCall: Fn,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bypass?: (input: any, context: any) => boolean,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onHit?: (input: any, context: any, data: any) => void,
): Fn {
  const wrapped = async (...args: Parameters<Fn>): Promise<ToolResult<unknown>> => {
    if (isCacheDisabled()) return origCall(...args)
    const input = args[0]
    // A throwing hook must not take the tool call down with it — this wrapper
    // sits in front of every cacheable tool, and a cache optimisation is never
    // worth failing the user's request over. Falling through means "use the
    // cache as before", the pre-hook behavior.
    let skipCache = false
    if (bypass) {
      try {
        skipCache = bypass(input, args[1])
      } catch (e) {
        // logError takes a single argument here, so name the source inside the
        // error rather than dropping the context: a bare stack from this frame
        // says nothing about WHICH tool's predicate misbehaved.
        logError(
          new Error(
            `${toolName}.bypassResultCache threw; falling back to normal caching`,
            { cause: e },
          ),
        )
      }
    }
    if (skipCache) return origCall(...args)
    const hit = getCached(toolName, input)
    if (hit) {
      if (onHit) {
        try {
          onHit(input, args[1], hit.data)
        } catch (e) {
          logError(
            new Error(
              `${toolName}.onCacheHit threw; serving the cached result`,
              { cause: e },
            ),
          )
        }
      }
      return { data: hit.data, mcpMeta: hit.mcpMeta }
    }
    const result = await origCall(...args)
    if (
      !result.newMessages?.length &&
      !result.contextModifier &&
      !result.noResultCache
    ) {
      setCached(toolName, input, result.data, result.mcpMeta)
    }
    return result
  }
  return wrapped as Fn
}
