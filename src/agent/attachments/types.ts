// Pure-type module: zero runtime imports. All imports below must be `import type`
// so this file participates in no module cycles and is erased at compile time.
import type { Output as FileReadToolOutput } from 'src/tools/FileReadTool/FileReadTool.js'
import type { TodoList } from 'src/tools/TodoWriteTool/types.js'
import type { Task } from 'src/agent/tasks/tasks.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd.js'
import type { MemoryScope } from 'src/memory/memdir/memoryScopes.js'
import type { DiagnosticFile } from 'src/platform/diagnosticTracking.js'
import type { MessageOrigin } from 'src/shared/types/message.js'
import type { UUID } from 'crypto'
import type {
  ContentBlockParam,
} from '@anthropic-ai/sdk/resources/messages.mjs'
import type { ReadResourceResult } from '@modelcontextprotocol/client'
// DiscoverySignal lives in a stubbed/feature-gated module on external builds;
// inline the structural shape used by the Attachment union to avoid an
// unresolved-module error during typecheck.
type DiscoverySignal = unknown
import type {
  HookEvent,
  SyncHookJSONOutput,
} from 'src/platform/entrypoints/agentSdkTypes.js'
import type { HookBlockingError } from 'src/platform/lifecycleHooks/hooks.js'
import type { TaskType, TaskStatus } from 'src/agent/Task.js'

export type FileAttachment = {
  type: 'file'
  filename: string
  content: FileReadToolOutput
  /**
   * Whether the file was truncated due to size limits
   */
  truncated?: boolean
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
  /**
   * Text files only: the Read block's text as it rendered when the attachment
   * was created (snapshotReadResultText). Rendering `content` again reads
   * state a transcript does not keep — the once-per-agent reminder and the
   * memory age are keyed on the result object, the model gate and the line
   * format are live — and a resumed process must re-send the bytes the live
   * one sent (.claudin/rules/cache.md §7). Absent on attachments created
   * without it, which render live.
   */
  rendered?: string
}

export type CompactFileReferenceAttachment = {
  type: 'compact_file_reference'
  filename: string
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
}

/**
 * One MEMORY.md index as it entered context. `entryCount` counts the pointer
 * lines the model actually received; `totalEntryCount` counts what the file
 * holds on disk. They differ only when fitEntrypointContent cut the index's
 * tail at its line or byte cap — a failure that is otherwise silent.
 * `shortenedEntryCount` counts the entries that arrived without their hook
 * so that the rest could arrive at all (absent in older transcripts).
 */
export type MemoryIndexSummary = {
  path: string
  /** Path relative to CWD (or ~) at creation time, for stable display */
  displayPath: string
  /** Which directory's index. Transcripts written before 2026-10-09 say `'auto'` for private. */
  kind: MemoryScope | 'auto'
  entryCount: number
  totalEntryCount: number
  shortenedEntryCount?: number
}

export type PDFReferenceAttachment = {
  type: 'pdf_reference'
  filename: string
  pageCount: number
  fileSize: number
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
}

export type AlreadyReadFileAttachment = {
  type: 'already_read_file'
  filename: string
  content: FileReadToolOutput
  /**
   * Whether the file was truncated due to size limits
   */
  truncated?: boolean
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
}

export type AgentMentionAttachment = {
  type: 'agent_mention'
  agentType: string
}

export type AsyncHookResponseAttachment = {
  type: 'async_hook_response'
  processId: string
  hookName: string
  hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
  toolName?: string
  response: SyncHookJSONOutput
  stdout: string
  stderr: string
  exitCode?: number
}

export type HookAttachment =
  | HookCancelledAttachment
  | {
      type: 'hook_blocking_error'
      blockingError: HookBlockingError
      hookName: string
      toolUseID: string
      hookEvent: HookEvent
    }
  | HookNonBlockingErrorAttachment
  | HookErrorDuringExecutionAttachment
  | {
      type: 'hook_stopped_continuation'
      message: string
      hookName: string
      toolUseID: string
      hookEvent: HookEvent
    }
  | HookSuccessAttachment
  | {
      type: 'hook_additional_context'
      content: string[]
      hookName: string
      toolUseID: string
      hookEvent: HookEvent
    }
  | HookSystemMessageAttachment
  | HookPermissionDecisionAttachment

export type HookPermissionDecisionAttachment = {
  type: 'hook_permission_decision'
  decision: 'allow' | 'deny'
  toolUseID: string
  hookEvent: HookEvent
}

export type HookSystemMessageAttachment = {
  type: 'hook_system_message'
  content: string
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
}

export type HookCancelledAttachment = {
  type: 'hook_cancelled'
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
  command?: string
  durationMs?: number
}

export type HookErrorDuringExecutionAttachment = {
  type: 'hook_error_during_execution'
  content: string
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
  command?: string
  durationMs?: number
}

export type HookSuccessAttachment = {
  type: 'hook_success'
  content: string
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
  stdout?: string
  stderr?: string
  exitCode?: number
  command?: string
  durationMs?: number
}

export type HookNonBlockingErrorAttachment = {
  type: 'hook_non_blocking_error'
  hookName: string
  stderr: string
  stdout: string
  exitCode: number
  toolUseID: string
  hookEvent: HookEvent
  command?: string
  durationMs?: number
}

export type Attachment =
  /**
   * User at-mentioned the file
   */
  | FileAttachment
  | CompactFileReferenceAttachment
  | PDFReferenceAttachment
  | AlreadyReadFileAttachment
  /**
   * An at-mentioned file was edited
   */
  | {
      type: 'edited_text_file'
      filename: string
      snippet: string
    }
  /**
   * Read files a child of this session wrote (childWrites.ts): names, no diff
   */
  | {
      type: 'child_written_files'
      /** Absolute paths, sorted */
      filenames: string[]
      /** Each path relative to CWD at creation time, for stable display */
      displayPaths: string[]
    }
  | {
      type: 'edited_image_file'
      filename: string
      content: FileReadToolOutput
    }
  | {
      type: 'directory'
      path: string
      content: string
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      type: 'selected_lines_in_ide'
      ideName: string
      lineStart: number
      lineEnd: number
      filename: string
      content: string
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      type: 'opened_file_in_ide'
      filename: string
    }
  | {
      type: 'todo_reminder'
      content: TodoList
      itemCount: number
    }
  | {
      type: 'task_reminder'
      content: Task[]
      itemCount: number
    }
  | {
      type: 'nested_memory'
      path: string
      content: MemoryFileInfo
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      /**
       * Render-only: a run of consecutive `nested_memory` attachments
       * collapsed by `collapseNestedMemory`. It never reaches
       * `normalizeAttachmentForAPI` — the individual `nested_memory`
       * messages are what carry the file contents to the model. `type` is
       * the file's MemoryFileInfo type — what tells a memory-directory file
       * (AutoMem/TeamMem) from a rule on the count line.
       */
      type: 'nested_memory_batch'
      files: { path: string; displayPath: string; type: MemoryFileInfo['type'] }[]
    }
  | {
      type: 'dynamic_skill'
      skillDir: string
      skillNames: string[]
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      type: 'skill_listing'
      content: string
      skillCount: number
      isInitial: boolean
    }
  | {
      type: 'bash_git_instructions'
      content: string
    }
  | {
      type: 'skill_discovery'
      skills: { name: string; description: string; shortId?: string }[]
      signal: DiscoverySignal
      source: 'native' | 'aki' | 'both'
    }
  | {
      type: 'queued_command'
      prompt: string | Array<ContentBlockParam>
      source_uuid?: UUID
      imagePasteIds?: number[]
      /** Original queue mode — 'prompt' for user messages, 'task-notification' for system events */
      commandMode?: string
      /** Provenance carried from QueuedCommand so mid-turn drains preserve it */
      origin?: MessageOrigin
      /** Carried from QueuedCommand.isMeta — distinguishes human-typed from system-injected */
      isMeta?: boolean
    }
  | {
      type: 'output_style'
      style: string
    }
  | {
      type: 'diagnostics'
      files: DiagnosticFile[]
      isNew: boolean
    }
  | {
      type: 'plan_mode'
      reminderType: 'full' | 'sparse'
      isSubAgent?: boolean
      /**
       * Sub-agents only: whether the child holds ExitPlanMode, i.e. whether it
       * can submit a plan at all. Decides between the full plan-file brief and
       * the short read-only notice (#224).
       */
      canExitPlanMode?: boolean
      planFilePath: string
      planExists: boolean
      /**
       * The reminder as the model received it, rendered by the producer
       * (snapshotPlanModeReminder). The text reads live state — the interview
       * flag, the Plan-agent count, allowedTools, the scratchpad path — and a
       * resumed process must re-send the bytes the live one sent
       * (.claudin/rules/cache.md §7). Absent on attachments created without
       * it, which render live.
       */
      rendered?: string
    }
  | {
      type: 'plan_mode_reentry'
      planFilePath: string
    }
  | {
      type: 'plan_mode_exit'
      planFilePath: string
      planExists: boolean
    }
  | {
      type: 'auto_mode'
      reminderType: 'full' | 'sparse'
    }
  | {
      type: 'auto_mode_exit'
    }
  | {
      type: 'critical_system_reminder'
      content: string
    }
  /**
   * The active /goal, re-attached after a compaction so the summary cannot
   * lose it. `content` is rendered once, by buildGoalStatusText, so a resumed
   * process re-sends the same bytes.
   */
  | {
      type: 'goal_status'
      content: string
    }
  | {
      type: 'plan_file_reference'
      planFilePath: string
      planContent: string
    }
  | {
      type: 'mcp_resource'
      server: string
      uri: string
      name: string
      description?: string
      content: ReadResourceResult
    }
  /**
   * MCP resources that changed after this thread read them
   * (src/mcp/resourceChanges.ts). Only the fact, never the content; renders
   * from its own payload, so a resume re-sends the same bytes.
   */
  | {
      type: 'mcp_resource_changed'
      changes: { server: string; uri: string }[]
    }
  | {
      type: 'command_permissions'
      allowedTools: string[]
      model?: string
    }
  | AgentMentionAttachment
  | {
      type: 'task_status'
      taskId: string
      taskType: TaskType
      status: TaskStatus
      description: string
      deltaSummary: string | null
      outputFilePath?: string
      command?: string
    }
  /**
   * Containers whose state moved since the last turn. Emitted ONLY on a
   * transition — a stack that is simply up costs nothing, which is the whole
   * cost model of the container panel.
   *
   * Every field is a fact that only changes when the container does. Nothing
   * derived from a clock may go in here: a value that is recomputed each turn
   * mutates bytes behind the prompt-cache marker and rebills the whole prefix
   * (.claudin/rules/cache.md §1). That rules out docker's own `Status` string
   * ("Up 2 hours"), which is why only the state WORD is carried.
   */
  | {
      type: 'container_transition'
      transitions: {
        /** Container name with the compose project prefix dropped. */
        name: string
        /** State word before this change, or null on a first sighting. */
        from: string | null
        /** State word now. */
        to: string
        /** One-line diagnosis, when something is actually wrong. */
        issue?: string
      }[]
      /** Containers that also changed but were dropped to bound the burst. */
      elidedCount: number
    }
  | AsyncHookResponseAttachment
  | {
      type: 'token_usage'
      used: number
      total: number
      remaining: number
    }
  | {
      type: 'budget_usd'
      used: number
      total: number
      remaining: number
    }
  | {
      type: 'output_token_usage'
      turn: number
      session: number
      budget: number | null
    }
  | {
      type: 'structured_output'
      data: unknown
    }
  | TeammateMailboxAttachment
  | TeamContextAttachment
  | HookAttachment
  | {
      type: 'invoked_skills'
      skills: Array<{
        name: string
        path: string
        content: string
      }>
    }
  | {
      type: 'max_turns_reached'
      maxTurns: number
      turnCount: number
    }
  | {
      type: 'current_session_memory'
      content: string
      path: string
      tokenCount: number
    }
  | {
      type: 'teammate_shutdown_batch'
      count: number
    }
  | {
      type: 'compaction_reminder'
    }
  | {
      type: 'context_efficiency'
    }
  | {
      type: 'date_change'
      newDate: string
    }
  | {
      type: 'ultrathink_effort'
      level: 'high'
    }
  | {
      type: 'deferred_tools_delta'
      addedNames: string[]
      addedLines: string[]
      removedNames: string[]
    }
  | {
      type: 'agent_listing_delta'
      addedTypes: string[]
      addedLines: string[]
      removedTypes: string[]
      /** True when this is the first announcement in the conversation */
      isInitial: boolean
    }
  | {
      type: 'mcp_instructions_delta'
      addedNames: string[]
      addedBlocks: string[]
      removedNames: string[]
      outlivesClip?: true
    }
  | {
      // Phase 2 static-dedup: emit CLAUDE.md body once (or when changed)
      // instead of re-prepending the full content every turn. See
      // src/memory/instructions/claudeMdDelta.ts for the scan+diff rationale.
      type: 'claude_md_delta'
      addedContent: string
      contentHash: string
      isInitial: boolean
      // Per-file hashes, and a delta of only the changed files: see
      // ClaudeMdDelta. Absent from transcripts written before 2026-12-19.
      blockHashes?: Record<string, string>
      partial?: boolean
      removedPaths?: string[]
      /**
       * Told once: the next scan of the history counts it as told and does not
       * say it again. Inside the tool_result it came behind, it was gone for
       * good when a clip took that: 29 of 69 changes of CLAUDE.md over
       * 2026-12-18..01-01, and the whole of it after 4 of 10 compactions in the
       * middle of a turn. So it stays beside the result (normalize.ts). Set
       * where it is announced, which leaves older transcripts their bytes.
       */
      outlivesClip?: true
    }
  | {
      // Render-only counterpart of `claude_md_delta`: the two MEMORY.md
      // indexes ship inside that attachment's body, which renders null
      // because it carries the whole CLAUDE.md family. This one carries no
      // content — `normalizeAttachmentForAPI` returns [] — and exists so the
      // indexes entering context are visible in the transcript, the way
      // `nested_memory_batch` makes loaded rules visible. Producer:
      // getMemoryIndexAttachment in src/agent/attachments/injections.ts.
      type: 'memory_index'
      indexes: MemoryIndexSummary[]
    }
  | {
      // Phase 2 static-dedup: emit gitStatus on turn 1, and again after a
      // /cd. The snapshot is immutable by design for the directory it was
      // taken in (`cwd`, absent in older transcripts). See
      // src/vcs/git/gitStatusDelta.ts.
      type: 'git_status_delta'
      content: string
      cwd?: string
    }
  | {
      // Phase 2 static-dedup: todo/task reminder diff. See
      // src/agent/todoReminderDelta.ts.
      type: 'todo_reminder_delta'
      added: Array<{ id: string; status: string; text: string }>
      statusChanged: Array<{
        id: string
        priorStatus: string
        newStatus: string
        text: string
      }>
      removedIds: string[]
      isInitial: boolean
      snapshot: Array<{ id: string; status: string }>
    }
  | {
      // End-of-turn task-list reconciliation nudge. See
      // src/agent/query/taskReconcile.ts for the trigger rules and for why this is
      // an attachment rather than a loop continuation.
      type: 'task_reconcile'
      reason: 'orphan_in_progress' | 'untouched_list'
      stale: Array<{ id: string; subject: string; status: string }>
      /** Open-task state this fired for; the repeat-cap compares against it. */
      signature: string
    }
  | {
      // The working directory, worktree flag or additional directories moved
      // since the system prompt's frozen Environment section was rendered.
      // See src/agent/prompts/envDelta.ts.
      type: 'env_delta'
      cwd: string
      isWorktree: boolean
      additionalDirectories: string[]
    }
  | {
      // The stack of pull requests the current branch is in, or that it left
      // one. See src/vcs/stack/stackDelta.ts.
      type: 'stack_delta'
      content: string
    }
  | {
      type: 'companion_intro'
      name: string
      species: string
    }
  | {
      type: 'bagel_console'
      errorCount: number
      warningCount: number
      sample: string
    }

export type TeammateMailboxAttachment = {
  type: 'teammate_mailbox'
  messages: Array<{
    from: string
    text: string
    timestamp: string
    color?: string
    summary?: string
  }>
}

export type TeamContextAttachment = {
  type: 'team_context'
  agentId: string
  agentName: string
  teamName: string
  teamConfigPath: string
  taskListPath: string
}
