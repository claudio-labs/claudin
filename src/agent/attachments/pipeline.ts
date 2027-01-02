// Attachment orchestration: composes every per-turn attachment producer
// into a single bounded pipeline with an early kill-switch
// (CLAUDIN_DISABLE_ATTACHMENTS / CLAUDIN_SIMPLE), a 1-second
// abort fence, and parallel main-thread / shared-thread fan-out.
//
// Extracted from src/agent/attachments/attachments.ts as the final step of the split.
import type { ToolUseContext } from 'src/tools/Tool.js'
import { createAbortController } from 'src/shared/abortController.js'
import type { IDESelection } from 'src/platform/ide/useIdeSelection.js'
import type {
  AttachmentMessage,
  Message,
} from 'src/shared/types/message.js'
import {
  type QueuedCommand,
  getImagePasteIds,
  isValidImagePaste,
} from 'src/shared/types/textInputTypes.js'
import type {
  ContentBlockParam,
  ImageBlockParam,
  Base64ImageSource,
} from '@anthropic-ai/sdk/resources/messages.mjs'
import { maybeResizeAndDownsampleImageBlock } from 'src/terminal/image/imageResizer.js'
import type { PastedContent } from 'src/platform/config/config.js'
import { drainPendingMessages } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import { pendingMessageOrigin } from 'src/agent/messages/interAgentMessages.js'
import type { QuerySource } from 'src/agent/prompts/querySource.js'
import { extractTextContent } from 'src/agent/messages/messages.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { feature } from 'bun:bundle'
import { isAgentSwarmsEnabled } from 'src/agent/coordinator/agentSwarmsEnabled.js'
import { isBuddyEnabled } from 'src/terminal/buddy/feature.js'
import { getCompanionIntroAttachment } from 'src/terminal/buddy/prompt.js'
import { isTodoV2Enabled } from 'src/agent/tasks/tasks.js'
import { getTaskReconcileAttachments } from 'src/agent/query/taskReconcile.js'
import { isInlineNotificationMode } from 'src/agent/query/midTurnDrain.js'
import type { Attachment } from 'src/agent/attachments/types.js'
import { maybe, createAttachmentMessage } from 'src/agent/attachments/shared.js'
import {
  processAtMentionedFiles,
  processMcpResourceAttachments,
  processAgentMentions,
  getSelectedLinesFromIDE,
  getOpenedFileFromIDE,
  getChangedFiles,
  getDynamicSkillAttachments,
  getDiagnosticAttachments,
  getLSPDiagnosticAttachments,
  getAsyncHookResponseAttachments,
  getTeammateMailboxAttachments,
  getMcpResourceChangeAttachments,
} from 'src/agent/attachments/services.js'
import {
  getDateChangeAttachments,
  getUltrathinkEffortAttachment,
  getDeferredToolsDeltaAttachment,
  getAgentListingDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
  getClaudeMdDeltaAttachment,
  getMemoryIndexAttachment,
  getGitStatusDeltaAttachment,
  getEnvDeltaAttachment,
  getStackDeltaAttachment,
  getCriticalSystemReminderAttachment,
  getOutputStyleAttachment,
  getTeamContextAttachment,
  getTokenUsageAttachment,
  getOutputTokenUsageAttachment,
  getMaxBudgetUsdAttachment,
} from 'src/agent/attachments/injections.js'
import {
  getPlanModeAttachments,
  getPlanModeExitAttachment,
  getAutoModeAttachments,
  getAutoModeExitAttachment,
  getTodoReminderAttachments,
  getTaskReminderAttachments,
  getUnifiedTaskAttachments,
  getActiveBackgroundTaskReminders,
  getContainerTransitionAttachments,
} from 'src/agent/attachments/lifecycle.js'
import { getNestedMemoryAttachments } from 'src/agent/attachments/memory.js'
import {
  getSkillListingAttachments,
  getBashGitInstructionsAttachment,
} from 'src/agent/attachments/skill-bash-gates.js'

type AttachmentOptions = {
  skipSkillDiscovery?: boolean
  /** The input was written by another agent, not this session's user. */
  skipInputDirectives?: boolean
}

/**
 * This is janky
 * TODO: Generate attachments when we create messages
 */
export async function getAttachments(
  input: string | null,
  toolUseContext: ToolUseContext,
  ideSelection: IDESelection | null,
  queuedCommands: QueuedCommand[],
  messages?: Message[],
  querySource?: QuerySource,
  options?: AttachmentOptions,
): Promise<Attachment[]> {
  if (
    isEnvTruthy(process.env.CLAUDIN_DISABLE_ATTACHMENTS) ||
    isEnvTruthy(process.env.CLAUDIN_SIMPLE)
  ) {
    // query.ts:removeFromQueue dequeues these unconditionally after
    // getAttachmentMessages runs — returning [] here silently drops them.
    // Coworker runs with --bare and depends on task-notification for
    // mid-tool-call notifications from Local*Task/Remote*Task.
    return getQueuedCommandAttachments(queuedCommands)
  }

  // This will slow down submissions
  // TODO: Compute attachments as the user types, not here (though we use this
  // function for slash command prompts too)
  const abortController = createAbortController()
  const timeoutId = setTimeout(ac => ac.abort(), 1000, abortController)
  const context = { ...toolUseContext, abortController }

  const isMainThread = !toolUseContext.agentId

  // Subagents whose definition sets omitClaudeMd/omitGitStatus (Plan,
  // WebResearcher…) get those flags mirrored onto their context by
  // runAgent. The delta producers below read GLOBAL context state, so
  // without these gates they re-inject CLAUDE.md/rules/memory/gitStatus
  // that runAgent deliberately stripped from the subagent's userContext.
  const omitClaudeMd = toolUseContext.omitClaudeMdAttachments === true
  const omitMemoryIndexes = toolUseContext.omitMemoryIndexAttachments === true
  const omitGitStatus = toolUseContext.omitGitStatusAttachments === true

  // Text another agent wrote reaches the model literally: an @-mention, an MCP
  // resource reference, an agent mention or the ultrathink keyword is a
  // directive only this session's user may issue.
  const directiveInput = options?.skipInputDirectives ? null : input

  // Attachments which are added in response to on user input
  const userInputAttachments = directiveInput
    ? [
        maybe('at_mentioned_files', () =>
          processAtMentionedFiles(directiveInput, context),
        ),
        maybe('mcp_resources', () =>
          processMcpResourceAttachments(directiveInput, context),
        ),
        maybe('agent_mentions', () =>
          Promise.resolve(
            processAgentMentions(
              directiveInput,
              toolUseContext.options.agentDefinitions.activeAgents,
            ),
          ),
        ),
      ]
    : []

  // Process user input attachments first (includes @mentioned files)
  // This ensures files are added to nestedMemoryAttachmentTriggers before nested_memory processes them
  const userAttachmentResults = await Promise.all(userInputAttachments)

  // Thread-safe attachments available in sub-agents
  // NOTE: These must be created AFTER userInputAttachments completes to ensure
  // nestedMemoryAttachmentTriggers is populated before getNestedMemoryAttachments runs
  //
  // Every producer below runs for sub-agents too, and for a sub-agent this
  // pipeline ONLY ever runs mid-tool-loop — query.ts calls it with
  // `input === null` after each batch of tool results, so whatever it emits is
  // merged into the same user turn as the tool_result before it. That is what
  // made the parent's mode reminders read as text injected by the page a
  // WebResearcher had just fetched (#224). So before adding one here, decide
  // which of these three it is (#227 classified the rest):
  //
  //  1. PER-CHILD — its input arrives on the ToolUseContext or in `messages`.
  //     queued_commands, changed_files (readFileState is cloned per child),
  //     nested_memory + dynamic_skill (Sets created fresh in
  //     createSubagentContext), agent_pending_messages and task_reconcile
  //     (both already gated on agentId), critical_system_reminder (comes from
  //     the agent definition, never the parent), mcp_instructions_delta and
  //     agent_listing_delta (pure over the child's own messages). Nothing to do.
  //
  //  2. SESSION-OWNED — reads state the session owns, not the conversation.
  //     Gate it with ownsSessionScopedState (threadOwnership.ts), which lets a
  //     teammate's own loop through and a sub-agent it spawned not:
  //     teammate_mailbox and the TodoV2 branch of todo_reminders. A plain
  //     agentId gate is right only where the resource has exactly one owner —
  //     date_change (one process-global date slot) and companion_intro (a REPL
  //     sprite), like the four mode producers #224 fixed. Put the gate AHEAD
  //     of the read whenever the producer consumes a one-shot or marks
  //     something read, or the child returns [] having already destroyed what
  //     the parent was owed.
  //
  //  3. GLOBAL BUT LOAD-BEARING — claude_md_delta, memory_index and
  //     git_status_delta read process-global context, and must NOT be gated:
  //     filterStaticDedupKeys (providers/transport/api.ts) strips claudeMd and
  //     gitStatus from prependUserContext on every request, sub-agents
  //     included, so for a child that sets no omit flag these attachments are
  //     the only delivery path there is.
  //
  // Two below are safe only by accident, so check them if you change their
  // callers: ultrathink_effort takes `input`, which is always null for a
  // child, and team_context bails on hasAssistantMessage, which a child's
  // mid-loop messages always have. skill_listing and bash_git_instructions
  // key their "already sent" latches by agent, but their --resume suppress
  // flags are process-global one-shots either thread could consume.
  const allThreadAttachments = [
    // queuedCommands is already agent-scoped by the drain gate in query.ts —
    // main thread gets agentId===undefined, subagents get their own agentId.
    // Must run for all threads or subagent notifications drain into the void
    // (removed from queue by removeFromQueue but never attached).
    maybe('queued_commands', () => getQueuedCommandAttachments(queuedCommands)),
    maybe('date_change', () =>
      Promise.resolve(getDateChangeAttachments(toolUseContext)),
    ),
    maybe('ultrathink_effort', () =>
      Promise.resolve(getUltrathinkEffortAttachment(directiveInput)),
    ),
    maybe('deferred_tools_delta', () =>
      Promise.resolve(
        getDeferredToolsDeltaAttachment(
          toolUseContext.options.tools,
          toolUseContext.options.mainLoopModel,
          messages,
          {
            callSite: isMainThread
              ? 'attachments_main'
              : 'attachments_subagent',
          },
        ),
      ),
    ),
    maybe('agent_listing_delta', () =>
      Promise.resolve(getAgentListingDeltaAttachment(toolUseContext, messages)),
    ),
    maybe('mcp_instructions_delta', () =>
      Promise.resolve(
        getMcpInstructionsDeltaAttachment(
          toolUseContext.options.mcpClients,
          toolUseContext.options.tools,
          toolUseContext.options.mainLoopModel,
          messages,
          { subagent: !isMainThread },
        ),
      ),
    ),
    // Static-dedup deltas: emit only when the underlying content
    // changed since the last announcement. Replaces the always-emit
    // path that previously re-shipped CLAUDE.md / gitStatus / memory
    // every turn via prependUserContext / appendSystemContext. The
    // swap-in wiring lives in api.ts.
    ...(omitClaudeMd
      ? []
      : [
          maybe('claude_md_delta', () =>
            getClaudeMdDeltaAttachment(messages, { omitMemoryIndexes, subagent: !isMainThread }),
          ),
        ]),
    // Render-only sibling of claude_md_delta: the line that says the MEMORY.md
    // indexes loaded. Same two gates, since it describes exactly the content
    // those gates strip from the delta above.
    ...(omitClaudeMd || omitMemoryIndexes
      ? []
      : [maybe('memory_index', () => getMemoryIndexAttachment(messages))]),
    ...(omitGitStatus
      ? []
      : [
          maybe('git_status_delta', () =>
            getGitStatusDeltaAttachment(messages),
          ),
        ]),
    ...(isBuddyEnabled()
      ? [
          maybe('companion_intro', () =>
            Promise.resolve(
              getCompanionIntroAttachment(messages, toolUseContext.agentId),
            ),
          ),
        ]
      : []),
    maybe('changed_files', () => getChangedFiles(context)),
    // nested_memory carries per-directory CLAUDE.md + .claudin/rules content
    // — same class of material as claudeMd, so the same omission applies.
    ...(omitClaudeMd
      ? []
      : [maybe('nested_memory', () => getNestedMemoryAttachments(context))]),
    maybe('dynamic_skill', () => getDynamicSkillAttachments(context)),
    maybe('skill_listing', () => getSkillListingAttachments(context)),
    maybe('bash_git_instructions', () =>
      getBashGitInstructionsAttachment(context),
    ),
    // Inter-turn skill discovery now runs via startSkillDiscoveryPrefetch
    // (query.ts, concurrent with the main turn). The blocking call that
    // previously lived here was the assistant_turn signal — 97% of those
    // Haiku calls found nothing in prod. Prefetch + await-at-collection
    // replaces it; see src/skills/search/prefetch.ts.
    maybe('plan_mode', () => getPlanModeAttachments(messages, toolUseContext)),
    maybe('plan_mode_exit', () => getPlanModeExitAttachment(toolUseContext)),
    ...(feature('TRANSCRIPT_CLASSIFIER')
      ? [
          maybe('auto_mode', () =>
            getAutoModeAttachments(messages, toolUseContext),
          ),
          maybe('auto_mode_exit', () =>
            getAutoModeExitAttachment(toolUseContext),
          ),
        ]
      : []),
    maybe('todo_reminders', () =>
      isTodoV2Enabled()
        ? getTaskReminderAttachments(messages, toolUseContext)
        : getTodoReminderAttachments(messages, toolUseContext),
    ),
    // Only on a real user turn. The tool loop calls this pipeline again after
    // every batch of tool results with input === null; firing there would
    // staple the reminder onto a file read mid-turn, which reads to the model
    // exactly like injected text — it flagged it as such when tried.
    ...(input !== null
      ? [
          maybe('task_reconcile', () =>
            getTaskReconcileAttachments(messages, toolUseContext),
          ),
        ]
      : []),
    ...(isAgentSwarmsEnabled()
      ? [
          // Skip teammate mailbox for the session_memory forked agent.
          // It shares AppState.teamContext with the leader, so isTeamLead resolves
          // true and it reads+marks-as-read the leader's DMs as ephemeral attachments,
          // silently stealing messages that should be delivered as permanent turns.
          ...(querySource === 'session_memory'
            ? []
            : [
                maybe('teammate_mailbox', async () =>
                  getTeammateMailboxAttachments(toolUseContext),
                ),
              ]),
          maybe('team_context', async () =>
            getTeamContextAttachment(messages ?? []),
          ),
        ]
      : []),
    maybe('agent_pending_messages', async () =>
      getAgentPendingMessageAttachments(toolUseContext),
    ),
    // Per-child: a sub-agent is told only of what it read itself, the main
    // thread of every read (resourceChanges.ts).
    maybe('mcp_resource_changed', async () =>
      getMcpResourceChangeAttachments(toolUseContext),
    ),
    maybe('critical_system_reminder', () =>
      Promise.resolve(getCriticalSystemReminderAttachment(toolUseContext)),
    ),
  ]

  // Attachments which are semantically only for the main conversation or don't have concurrency-safe implementations
  const mainThreadAttachments = isMainThread
    ? [
        maybe('ide_selection', async () =>
          getSelectedLinesFromIDE(ideSelection, toolUseContext),
        ),
        maybe('ide_opened_file', async () =>
          getOpenedFileFromIDE(ideSelection, toolUseContext),
        ),
        // Once per prompt, like task_reconcile: the system prompt already
        // carries the style, and every mid-turn pass would add another copy.
        ...(input !== null
          ? [
              maybe('output_style', async () =>
                Promise.resolve(getOutputStyleAttachment()),
              ),
            ]
          : []),
        maybe('env_delta', async () =>
          Promise.resolve(getEnvDeltaAttachment(messages, toolUseContext)),
        ),
        maybe('stack_delta', () => getStackDeltaAttachment(messages)),
        maybe('diagnostics', async () =>
          getDiagnosticAttachments(toolUseContext),
        ),
        maybe('lsp_diagnostics', async () =>
          getLSPDiagnosticAttachments(toolUseContext),
        ),
        maybe('unified_tasks', async () =>
          getUnifiedTaskAttachments(toolUseContext),
        ),
        maybe('active_task_reminders', async () =>
          getActiveBackgroundTaskReminders(toolUseContext, messages),
        ),
        maybe('container_transitions', async () =>
          getContainerTransitionAttachments(toolUseContext),
        ),
        maybe('async_hook_responses', async () =>
          getAsyncHookResponseAttachments(),
        ),
        maybe('token_usage', async () =>
          Promise.resolve(
            getTokenUsageAttachment(
              messages ?? [],
              toolUseContext.options.mainLoopModel,
            ),
          ),
        ),
        maybe('budget_usd', async () =>
          Promise.resolve(
            getMaxBudgetUsdAttachment(toolUseContext.options.maxBudgetUsd),
          ),
        ),
        maybe('output_token_usage', async () =>
          Promise.resolve(getOutputTokenUsageAttachment()),
        ),
      ]
    : []

  // Process thread and main thread attachments in parallel (no dependencies between them)
  const [threadAttachmentResults, mainThreadAttachmentResults] =
    await Promise.all([
      Promise.all(allThreadAttachments),
      Promise.all(mainThreadAttachments),
    ])

  clearTimeout(timeoutId)
  // Defensive: a getter leaking [undefined] crashes .map(a => a.type) below.
  const merged = [
    ...userAttachmentResults.flat(),
    ...threadAttachmentResults.flat(),
    ...mainThreadAttachmentResults.flat(),
  ].filter((a): a is Attachment => a !== undefined && a !== null)

  // Dedup task_status by taskId — getUnifiedTaskAttachments and the per-turn
  // reminder may both emit for the same taskId; the unified one wins because
  // it carries fresh Progress: data. Order in `merged` is preserved by
  // Promise.all + flat(), so first-seen is the right one to keep.
  const seenTaskStatusIds = new Set<string>()
  return merged.filter(a => {
    if (a.type !== 'task_status') return true
    if (seenTaskStatusIds.has(a.taskId)) return false
    seenTaskStatusIds.add(a.taskId)
    return true
  })
}

export async function getQueuedCommandAttachments(
  queuedCommands: QueuedCommand[],
): Promise<Attachment[]> {
  if (!queuedCommands) {
    return []
  }
  // Include both 'prompt' and 'task-notification' commands as attachments.
  // During long agentic loops, task-notification commands would otherwise
  // stay in the queue permanently: useQueueProcessor can't run while a query
  // is active.
  const filtered = queuedCommands.filter(_ =>
    isInlineNotificationMode(_.mode),
  )
  return Promise.all(
    filtered.map(async _ => {
      const imageBlocks = await buildImageContentBlocks(_.pastedContents)
      let prompt: string | Array<ContentBlockParam> = _.value
      if (imageBlocks.length > 0) {
        // Build content block array with text + images so the model sees them
        const textValue =
          typeof _.value === 'string'
            ? _.value
            : extractTextContent(_.value, '\n')
        prompt = [{ type: 'text' as const, text: textValue }, ...imageBlocks]
      }
      return {
        type: 'queued_command' as const,
        prompt,
        source_uuid: _.uuid,
        imagePasteIds: getImagePasteIds(_.pastedContents),
        commandMode: _.mode,
        origin: _.origin,
        isMeta: _.isMeta,
      }
    }),
  )
}

export function getAgentPendingMessageAttachments(
  toolUseContext: ToolUseContext,
): Attachment[] {
  const agentId = toolUseContext.agentId
  if (!agentId) return []
  const drained = drainPendingMessages(
    agentId,
    toolUseContext.getAppState,
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
  )
  return drained.map(msg => ({
    type: 'queued_command' as const,
    prompt: msg,
    origin: pendingMessageOrigin(msg),
    isMeta: true,
  }))
}

async function buildImageContentBlocks(
  pastedContents: Record<number, PastedContent> | undefined,
): Promise<ImageBlockParam[]> {
  if (!pastedContents) {
    return []
  }
  const imageContents = Object.values(pastedContents).filter(isValidImagePaste)
  if (imageContents.length === 0) {
    return []
  }
  const results = await Promise.all(
    imageContents.map(async img => {
      const imageBlock: ImageBlockParam = {
        type: 'image',
        source: {
          type: 'base64',
          media_type: (img.mediaType ||
            'image/png') as Base64ImageSource['media_type'],
          data: img.content,
        },
      }
      const resized = await maybeResizeAndDownsampleImageBlock(imageBlock)
      return resized.block
    }),
  )
  return results
}

export async function* getAttachmentMessages(
  input: string | null,
  toolUseContext: ToolUseContext,
  ideSelection: IDESelection | null,
  queuedCommands: QueuedCommand[],
  messages?: Message[],
  querySource?: QuerySource,
  options?: AttachmentOptions,
): AsyncGenerator<AttachmentMessage, void> {
  // TODO: Compute this upstream
  const attachments = await getAttachments(
    input,
    toolUseContext,
    ideSelection,
    queuedCommands,
    messages,
    querySource,
    options,
  )

  if (attachments.length === 0) {
    return
  }


  for (const attachment of attachments) {
    yield createAttachmentMessage(attachment)
  }
}
