// The Tool contract every tool satisfies, with Tools and the name lookups — moved out of Tool.ts.
import type {
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { z } from 'zod/v4'
import type { Command } from 'src/commands/commands.js'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type {
  AssistantMessage,
  Message,
  ProgressMessage,
} from 'src/shared/types/message.js'
// Import PermissionResult from centralized location to break import cycles
import type { PermissionResult } from 'src/shared/types/permissions.js'
import type { ToolProgressData } from 'src/shared/types/tools.js'
import type { Theme, ThemeName } from 'src/terminal/theme/theme.js'
import type { ToolRowIcons } from 'src/agent/ui/messages/toolRowIcons.js'
import type {
  ResolvedInput,
  ToolAdvice,
  ToolInputJSONSchema,
  ToolPermissionContext,
  ToolUseContext,
  ValidationResult,
} from 'src/tools/toolUseContext.js'
import type {
  AnyObject,
  HookUnits,
  ToolCallProgress,
  ToolResult,
} from 'src/tools/toolResult.js'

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
   * working set: to relieve context the client clips them to a stub
   * (`src/agent/compact/microCompact.ts`) and the server-side
   * `clear_tool_uses` context edit (retain cache profile,
   * `src/agent/cache/anthropic/apiMicrocompact.ts`) may wipe them. Set it on
   * read-only, re-runnable tools whose output can be regenerated (file reads,
   * searches, builds, test runs). Leave it unset on tools whose result is the
   * only record of a mutation (Edit/Write/Patch) or a sub-agent's report —
   * those must survive. Both lists are derived from the tool pool, so a new
   * tool opts in here instead of in a hand-maintained constant.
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
