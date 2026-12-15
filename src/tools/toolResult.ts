// What a tool call returns and reports while it runs — ToolResult, the progress types, HookUnits — moved out of Tool.ts.
import type { z } from 'zod/v4'
import type {
  AssistantMessage,
  AttachmentMessage,
  ProgressMessage,
  SystemMessage,
  UserMessage,
} from 'src/shared/types/message.js'
// Import tool progress types from centralized location to break import cycles
import type { ToolProgressData } from 'src/shared/types/tools.js'
import type { HookProgress } from 'src/shared/types/hooks.js'
import type { ToolUseContext } from 'src/tools/toolUseContext.js'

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
