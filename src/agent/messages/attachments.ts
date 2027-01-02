import type {
  ContentBlockParam,
  TextBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import { companionIntroText } from 'src/terminal/buddy/prompt.js'
import { renderEnvDelta } from 'src/agent/prompts/envDelta.js'
import { OUTPUT_STYLE_CONFIG } from 'src/agent/outputStyles/outputStyles.js'
import { DiagnosticTrackingService } from 'src/platform/diagnosticTracking.js'
import type { AnyObject } from 'src/tools/Tool.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { ExitPlanModeV2Tool } from 'src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import {
  FileReadTool,
  type Output as FileReadToolOutput,
} from 'src/tools/FileReadTool/FileReadTool.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { ATTACHED_FILE_MAX_LINES } from 'src/agent/attachments/config.js'
import { SEND_MESSAGE_TOOL_NAME } from 'src/tools/SendMessageTool/constants.js'
import { TASK_CREATE_TOOL_NAME } from 'src/tools/TaskCreateTool/constants.js'
import { TASK_OUTPUT_TOOL_NAME } from 'src/tools/TaskOutputTool/constants.js'
import { TASK_STOP_TOOL_NAME } from 'src/tools/TaskStopTool/prompt.js'
// prompt.ts is import-free, so naming the tool here costs nothing at load time.
import { CONTAINER_TOOL_NAME } from 'src/tools/ContainerTool/prompt.js'
import { TASK_UPDATE_TOOL_NAME } from 'src/tools/TaskUpdateTool/constants.js'
import { deferredToolsHeader } from 'src/tools/ToolSearchTool/prompt.js'
import { buildTaskReconcileReminder } from 'src/agent/query/taskReconcile.js'
import type {
  MessageOrigin,
  UserMessage,
} from 'src/shared/types/message.js'
import { isAgentSwarmsEnabled } from 'src/agent/coordinator/agentSwarmsEnabled.js'
import type { Attachment } from 'src/agent/attachments/attachments.js'
import { quote } from 'src/platform/bash/shellQuote.js'
import { logAntError } from 'src/shared/debug.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { formatFileSize, formatNumber } from 'src/shared/text/format.js'
import { logMCPDebug } from 'src/shared/log.js'
import { jsonStringify } from 'src/platform/slowOperations.js'
import { isTodoV2Enabled } from 'src/agent/tasks/tasks.js'
import type { Tool } from 'src/tools/Tool.js'
import { createUserMessage } from 'src/agent/messages/factories.js'
import { getAutoModeInstructions } from 'src/agent/messages/autoMode.js'
import { getPlanModeInstructions } from 'src/agent/messages/planMode.js'
import { renderNestedMemoryBlock } from 'src/memory/instructions/claudemd/memoryBlock.js'
import { renderMcpResourceChanges } from 'src/mcp/resourceChanges.js'
import {
  wrapCommandText,
  wrapInSystemReminder,
  wrapMessagesInSystemReminder,
} from 'src/agent/messages/text.js'

// Lazy import to avoid circular dependency (teammateMailbox -> teammate -> ... -> messages)
function getTeammateMailbox(): typeof import('src/agent/coordinator/teammateMailbox.js') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('src/agent/coordinator/teammateMailbox.js')
}

export function normalizeAttachmentForAPI(
  attachment: Attachment,
): UserMessage[] {
  if (isAgentSwarmsEnabled()) {
    if (attachment.type === 'teammate_mailbox') {
      return [
        createUserMessage({
          content: getTeammateMailbox().formatTeammateMessages(
            attachment.messages,
          ),
          isMeta: true,
        }),
      ]
    }
    if (attachment.type === 'team_context') {
      return [
        createUserMessage({
          content: `<system-reminder>
# Team Coordination

You are a teammate in team "${attachment.teamName}".

**Your Identity:**
- Name: ${attachment.agentName}

**Team Resources:**
- Team config: ${attachment.teamConfigPath}
- Task list: ${attachment.taskListPath}

**Team Leader:** The team lead's name is "team-lead". Send updates and completion notifications to them.

Read the team config to discover your teammates' names. Check the task list periodically. Create new tasks when work should be divided. Mark tasks resolved when complete.

**IMPORTANT:** Always refer to teammates by their NAME (e.g., "team-lead", "analyzer", "researcher"), never by UUID. When messaging, use the name directly:

\`\`\`json
{
  "to": "team-lead",
  "message": "Your message here",
  "summary": "Brief 5-10 word preview"
}
\`\`\`
</system-reminder>`,
          isMeta: true,
        }),
      ]
    }
  }


  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- teammate_mailbox/team_context/skill_discovery/bagel_console handled above
  // biome-ignore lint/nursery/useExhaustiveSwitchCases: teammate_mailbox/team_context/max_turns_reached/skill_discovery/bagel_console handled above, can't add case for dead code elimination
  switch (attachment.type) {
    case 'directory': {
      return wrapMessagesInSystemReminder([
        createToolUseMessage(BashTool.name, {
          command: `ls ${quote([attachment.path])}`,
          description: `Lists files in ${attachment.path}`,
        }),
        createToolResultMessage(BashTool, {
          stdout: attachment.content,
          stderr: '',
          interrupted: false,
        }),
      ])
    }
    case 'edited_text_file':
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `Note: ${attachment.filename} was modified, either by the user or by a linter. This change was intentional, so make sure to take it into account as you proceed (ie. don't revert it unless the user asks you to). Don't tell the user this, since they are already aware. Here are the relevant changes (shown with line numbers):\n${attachment.snippet}`,
          isMeta: true,
        }),
      ])
    case 'child_written_files': {
      // Modelled on the own-writes line (ownWrites.ts), and like it names only.
      // It asks for a new read where that line does not: Claudin's record of
      // the file matches the disk, so the next Edit goes through, while the
      // text in the conversation is the old one. Of ten edits made after this
      // note with no look in between, five quoted text that was gone.
      const subject =
        attachment.displayPaths.length === 1
          ? '1 file you had read was'
          : `${attachment.displayPaths.length} files you had read were`
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `(${subject} changed by your own background work — what you read above is out of date, read it again before you edit: ${attachment.displayPaths.join(', ')})`,
          isMeta: true,
        }),
      ])
    }
    case 'file': {
      const fileContent = attachment.content as FileReadToolOutput
      const readCall = createToolUseMessage(FileReadTool.name, {
        file_path: attachment.filename,
      })
      switch (fileContent.type) {
        case 'image':
        case 'notebook':
        case 'pdf':
          // Blocks rendered from the payload alone (a PDF's through its
          // supplementalContent).
          return wrapMessagesInSystemReminder([
            readCall,
            createToolResultMessage(FileReadTool, fileContent),
          ])
        case 'text': {
          return wrapMessagesInSystemReminder([
            readCall,
            // The block as it rendered at creation (snapshotReadResultText):
            // rendering the result again loses what rode on its identity.
            attachment.rendered !== undefined
              ? createRenderedToolResultMessage(FileReadTool.name, attachment.rendered)
              : createToolResultMessage(FileReadTool, fileContent),
            ...(attachment.truncated
              ? [
                  createUserMessage({
                    content: `Note: The file ${attachment.filename} was too large and has been truncated to the first ${ATTACHED_FILE_MAX_LINES} lines. Don't tell the user about this truncation. Use ${FileReadTool.name} to read more of the file if you need.`,
                    isMeta: true, // only claude will see this
                  }),
                ]
              : []),
          ])
        }
        case 'outline':
          // The restore read after a compaction asks for no view, so a file
          // over the auto-outline trigger comes back as its outline — which
          // rendered nothing and vanished (3 of 5 restored files, Mac 12-18).
          // Only from the snapshot taken at creation: one from before had
          // none and went out as nothing, which a resume must re-send.
          return attachment.rendered === undefined
            ? []
            : wrapMessagesInSystemReminder([
                readCall,
                createRenderedToolResultMessage(FileReadTool.name, attachment.rendered),
              ])
      }
      break
    }
    case 'compact_file_reference': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `Note: ${attachment.filename} was read before the last conversation was summarized, but the contents are too large to include. Use ${FileReadTool.name} tool if you need to access it.`,
          isMeta: true,
        }),
      ])
    }
    case 'pdf_reference': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content:
            `PDF file: ${attachment.filename} (${attachment.pageCount} pages, ${formatFileSize(attachment.fileSize)}). ` +
            `This PDF is too large to read all at once. You MUST use the ${FILE_READ_TOOL_NAME} tool with the pages parameter ` +
            `to read specific page ranges (e.g., pages: "1-5"). Do NOT call ${FILE_READ_TOOL_NAME} without the pages parameter ` +
            `or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. ` +
            `Maximum 20 pages per request.`,
          isMeta: true,
        }),
      ])
    }
    case 'selected_lines_in_ide': {
      const maxSelectionLength = 2000
      const content =
        attachment.content.length > maxSelectionLength
          ? attachment.content.substring(0, maxSelectionLength) +
            '\n... (truncated)'
          : attachment.content

      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The user selected the lines ${attachment.lineStart} to ${attachment.lineEnd} from ${attachment.filename}:\n${content}\n\nThis may or may not be related to the current task.`,
          isMeta: true,
        }),
      ])
    }
    case 'opened_file_in_ide': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The user opened the file ${attachment.filename} in the IDE. This may or may not be related to the current task.`,
          isMeta: true,
        }),
      ])
    }
    case 'plan_file_reference': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `A plan file exists from plan mode at: ${attachment.planFilePath}\n\nPlan contents:\n\n${attachment.planContent}\n\nIf this plan is relevant to the current work and not already complete, continue working on it.`,
          isMeta: true,
        }),
      ])
    }
    case 'invoked_skills': {
      if (attachment.skills.length === 0) {
        return []
      }

      const skillsContent = attachment.skills
        .map(
          skill =>
            `### Skill: ${skill.name}\nPath: ${skill.path}\n\n${skill.content}`,
        )
        .join('\n\n---\n\n')

      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The following skills were invoked in this session. Continue to follow these guidelines:\n\n${skillsContent}`,
          isMeta: true,
        }),
      ])
    }
    case 'todo_reminder': {
      if (isEnvTruthy(process.env.CLAUDIN_DISABLE_TOOL_REMINDERS)) {
        return []
      }
      const todoItems = attachment.content
        .map((todo, index) => `${index + 1}. [${todo.status}] ${todo.content}`)
        .join('\n')

      let message = `The TodoWrite tool hasn't been used recently. If you're working on tasks that would benefit from tracking progress, consider using the TodoWrite tool to track progress. Also consider cleaning up the todo list if has become stale and no longer matches what you are working on. Only use it if it's relevant to the current work. This is just a gentle reminder - ignore if not applicable. Make sure that you NEVER mention this reminder to the user\n`
      if (todoItems.length > 0) {
        message += `\n\nHere are the existing contents of your todo list:\n\n[${todoItems}]`
      }

      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: message,
          isMeta: true,
        }),
      ])
    }
    case 'task_reminder': {
      if (!isTodoV2Enabled()) {
        return []
      }
      if (isEnvTruthy(process.env.CLAUDIN_DISABLE_TOOL_REMINDERS)) {
        return []
      }
      const taskItems = attachment.content
        .map(task => `#${task.id}. [${task.status}] ${task.subject}`)
        .join('\n')

      let message = `The task tools haven't been used recently. If you're working on tasks that would benefit from tracking progress, consider using ${TASK_CREATE_TOOL_NAME} to add new tasks and ${TASK_UPDATE_TOOL_NAME} to update task status (set to in_progress when starting, completed when done). Also consider cleaning up the task list if it has become stale. Only use these if relevant to the current work. This is just a gentle reminder - ignore if not applicable. Make sure that you NEVER mention this reminder to the user\n`
      if (taskItems.length > 0) {
        message += `\n\nHere are the existing tasks:\n\n${taskItems}`
      }

      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: message,
          isMeta: true,
        }),
      ])
    }
    case 'nested_memory': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: renderNestedMemoryBlock(attachment.content),
          isMeta: true,
        }),
      ])
    }
    case 'dynamic_skill': {
      // Dynamic skills are informational for the UI only - the skills themselves
      // are loaded separately and available via the Skill tool
      return []
    }
    case 'memory_index': {
      // Render-only. The indexes themselves ride inside claude_md_delta;
      // announcing them a second time here would duplicate the whole body.
      return []
    }
    case 'skill_listing': {
      if (!attachment.content) {
        return []
      }
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The following skills are available for use with the Skill tool:\n\n${attachment.content}`,
          isMeta: true,
        }),
      ])
    }
    case 'bash_git_instructions': {
      if (!attachment.content) {
        return []
      }
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: attachment.content,
          isMeta: true,
        }),
      ])
    }
    case 'queued_command': {
      // Prefer explicit origin carried from the queue; fall back to commandMode
      // for task notifications (which predate origin).
      const origin: MessageOrigin | undefined =
        attachment.origin ??
        (attachment.commandMode === 'task-notification'
          ? { kind: 'task-notification' }
          : undefined)

      // Only hide from the transcript if the queued command was itself
      // system-generated. Human input drained mid-turn has no origin and no
      // QueuedCommand.isMeta — it should stay visible. Previously this
      // hardcoded isMeta:true, which hid user-typed messages in brief mode
      // (filterForBriefTool) and in normal mode (shouldShowUserMessage).
      const metaProp =
        origin !== undefined || attachment.isMeta
          ? ({ isMeta: true } as const)
          : {}

      if (Array.isArray(attachment.prompt)) {
        // Handle content blocks (may include images)
        const textContent = attachment.prompt
          .filter((block): block is TextBlockParam => block.type === 'text')
          .map(block => block.text)
          .join('\n')

        const imageBlocks = attachment.prompt.filter(
          block => block.type === 'image',
        )

        const content: ContentBlockParam[] = [
          {
            type: 'text',
            text: wrapCommandText(textContent, origin),
          },
          ...imageBlocks,
        ]

        return wrapMessagesInSystemReminder([
          createUserMessage({
            content,
            ...metaProp,
            origin,
            uuid: attachment.source_uuid,
          }),
        ])
      }

      // String prompt
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: wrapCommandText(String(attachment.prompt), origin),
          ...metaProp,
          origin,
          uuid: attachment.source_uuid,
        }),
      ])
    }
    case 'output_style': {
      const outputStyle =
        OUTPUT_STYLE_CONFIG[
          attachment.style as keyof typeof OUTPUT_STYLE_CONFIG
        ]
      if (!outputStyle) {
        return []
      }
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `${outputStyle.name} output style is active. Remember to follow the specific guidelines for this style.`,
          isMeta: true,
        }),
      ])
    }
    case 'diagnostics': {
      if (attachment.files.length === 0) return []

      // Use the centralized diagnostic formatting
      const diagnosticSummary =
        DiagnosticTrackingService.formatDiagnosticsSummary(attachment.files)

      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `<new-diagnostics>The following new diagnostic issues were detected:\n\n${diagnosticSummary}</new-diagnostics>`,
          isMeta: true,
        }),
      ])
    }
    case 'plan_mode': {
      return getPlanModeInstructions(attachment)
    }
    case 'plan_mode_reentry': {
      const content = `## Re-entering Plan Mode

You are returning to plan mode after having previously exited it. A plan file exists at ${attachment.planFilePath} from your previous planning session.

**Before proceeding with any new planning, you should:**
1. Read the existing plan file to understand what was previously planned
2. Evaluate the user's current request against that plan
3. Decide how to proceed:
   - **Different task**: If the user's request is for a different task—even if it's similar or related—start fresh by overwriting the existing plan
   - **Same task, continuing**: If this is explicitly a continuation or refinement of the exact same task, modify the existing plan while cleaning up outdated or irrelevant sections
4. Continue on with the plan process and most importantly you should always edit the plan file one way or the other before calling ${ExitPlanModeV2Tool.name}

Treat this as a fresh planning session. Do not assume the existing plan is relevant without evaluating it first.`

      return wrapMessagesInSystemReminder([
        createUserMessage({ content, isMeta: true }),
      ])
    }
    case 'plan_mode_exit': {
      const planReference = attachment.planExists
        ? ` The plan file is located at ${attachment.planFilePath} if you need to reference it.`
        : ''
      const content = `## Exited Plan Mode

You have exited plan mode. You can now make edits, run tools, and take actions.${planReference}`

      return wrapMessagesInSystemReminder([
        createUserMessage({ content, isMeta: true }),
      ])
    }
    case 'auto_mode': {
      return getAutoModeInstructions(attachment)
    }
    case 'auto_mode_exit': {
      const content = `## Exited Auto Mode

You have exited auto mode. The user may now want to interact more directly. You should ask clarifying questions when the approach is ambiguous rather than making assumptions.`

      return wrapMessagesInSystemReminder([
        createUserMessage({ content, isMeta: true }),
      ])
    }
    case 'critical_system_reminder':
    case 'goal_status': {
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: attachment.content, isMeta: true }),
      ])
    }
    case 'mcp_resource': {
      // Format the resource content similar to how file attachments work
      const content = attachment.content
      if (!content || !content.contents || content.contents.length === 0) {
        return wrapMessagesInSystemReminder([
          createUserMessage({
            content: `<mcp-resource server="${attachment.server}" uri="${attachment.uri}">(No content)</mcp-resource>`,
            isMeta: true,
          }),
        ])
      }

      // Transform each content item using the MCP transform function
      const transformedBlocks: ContentBlockParam[] = []

      // Handle the resource contents - only process text content
      for (const item of content.contents) {
        if (item && typeof item === 'object') {
          if ('text' in item && typeof item.text === 'string') {
            transformedBlocks.push(
              {
                type: 'text',
                text: 'Full contents of resource:',
              },
              {
                type: 'text',
                text: item.text,
              },
              {
                type: 'text',
                text: 'Do NOT read this resource again unless you think it may have changed, since you already have the full contents.',
              },
            )
          } else if ('blob' in item) {
            // Skip binary content including images
            const mimeType =
              'mimeType' in item
                ? String(item.mimeType)
                : 'application/octet-stream'
            transformedBlocks.push({
              type: 'text',
              text: `[Binary content: ${mimeType}]`,
            })
          }
        }
      }

      // If we have any content blocks, return them as a message
      if (transformedBlocks.length > 0) {
        return wrapMessagesInSystemReminder([
          createUserMessage({
            content: transformedBlocks,
            isMeta: true,
          }),
        ])
      } else {
        logMCPDebug(
          attachment.server,
          `No displayable content found in MCP resource ${attachment.uri}.`,
        )
        // Fallback if no content could be transformed
        return wrapMessagesInSystemReminder([
          createUserMessage({
            content: `<mcp-resource server="${attachment.server}" uri="${attachment.uri}">(No displayable content)</mcp-resource>`,
            isMeta: true,
          }),
        ])
      }
    }
    case 'agent_mention': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The user has expressed a desire to invoke the agent "${attachment.agentType}". Please invoke the agent appropriately, passing in the required context to it. `,
          isMeta: true,
        }),
      ])
    }
    case 'mcp_resource_changed': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: renderMcpResourceChanges(attachment.changes),
          isMeta: true,
        }),
      ])
    }
    case 'task_status': {
      const displayStatus =
        attachment.status === 'killed' ? 'stopped' : attachment.status

      // For stopped tasks, keep it brief — the work was interrupted and
      // the raw transcript delta isn't useful context.
      if (attachment.status === 'killed') {
        return [
          createUserMessage({
            content: wrapInSystemReminder(
              `Task "${attachment.description}" (${attachment.taskId}) was stopped by the user.`,
            ),
            isMeta: true,
          }),
        ]
      }

      // For running tasks, warn against spawning a duplicate. Emitted both
      // post-compaction (createAsyncAgentAttachmentsIfNeeded) and per-turn
      // (getActiveBackgroundTaskReminders) so the model retains the
      // taskId → description/command mapping after the spawn tool_result
      // scrolls out of context.
      if (attachment.status === 'running') {
        const kindLabel =
          attachment.taskType === 'local_bash'
            ? 'Background shell'
            : attachment.taskType === 'local_agent'
              ? 'Background agent'
              : 'Background task'

        const head = attachment.command
          ? `${kindLabel} "${attachment.description}" (${attachment.taskId}) is still running — command: \`${attachment.command}\`.`
          : `${kindLabel} "${attachment.description}" (${attachment.taskId}) is still running.`

        const parts = [head]
        if (attachment.deltaSummary) {
          parts.push(`Progress: ${attachment.deltaSummary}`)
        }

        const outputHint = attachment.outputFilePath
          ? `read partial output at ${attachment.outputFilePath}`
          : `check progress with the ${TASK_OUTPUT_TOOL_NAME} tool`

        if (attachment.taskType === 'local_bash') {
          parts.push(
            `Do NOT spawn a duplicate or try to find this process via pkill/lsof/ps. To restart it, use ${TASK_STOP_TOOL_NAME} with task_id "${attachment.taskId}" then re-run the command in background. To inspect it, ${outputHint}.`,
          )
        } else {
          parts.push(
            `Do NOT spawn a duplicate. You will be notified when it completes. You can ${outputHint} or send it a message with ${SEND_MESSAGE_TOOL_NAME}.`,
          )
        }

        return [
          createUserMessage({
            content: wrapInSystemReminder(parts.join(' ')),
            isMeta: true,
          }),
        ]
      }

      // For completed/failed tasks, include the full delta
      const messageParts: string[] = [
        `Task ${attachment.taskId}`,
        `(type: ${attachment.taskType})`,
        `(status: ${displayStatus})`,
        `(description: ${attachment.description})`,
      ]

      if (attachment.deltaSummary) {
        messageParts.push(`Delta: ${attachment.deltaSummary}`)
      }

      if (attachment.outputFilePath) {
        messageParts.push(
          `Read the output file to retrieve the result: ${attachment.outputFilePath}`,
        )
      } else {
        messageParts.push(
          `You can check its output using the ${TASK_OUTPUT_TOOL_NAME} tool.`,
        )
      }

      return [
        createUserMessage({
          content: wrapInSystemReminder(messageParts.join(' ')),
          isMeta: true,
        }),
      ]
    }
    case 'container_transition': {
      // One reminder for the whole burst, one line per container. Everything
      // here is a state word or a diagnosis summary — no uptime, no relative
      // time — so the bytes only move when a container actually does.
      const lines = attachment.transitions.map(t => {
        const change = t.from === null ? t.to : `${t.from} → ${t.to}`
        return t.issue ? `- ${t.name}: ${change} — ${t.issue}` : `- ${t.name}: ${change}`
      })
      if (attachment.elidedCount > 0) {
        lines.push(
          `${attachment.elidedCount} other container${attachment.elidedCount === 1 ? '' : 's'} also changed state.`,
        )
      }
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            [
              'Container state changed since the last turn:',
              ...lines,
              `Use the ${CONTAINER_TOOL_NAME} tool for logs or details.`,
            ].join('\n'),
          ),
          isMeta: true,
        }),
      ]
    }
    case 'async_hook_response': {
      const response = attachment.response
      const messages: UserMessage[] = []

      // Handle systemMessage
      if (response.systemMessage) {
        messages.push(
          createUserMessage({
            content: response.systemMessage,
            isMeta: true,
          }),
        )
      }

      // Handle additionalContext
      if (
        response.hookSpecificOutput &&
        'additionalContext' in response.hookSpecificOutput &&
        response.hookSpecificOutput.additionalContext
      ) {
        messages.push(
          createUserMessage({
            content: response.hookSpecificOutput.additionalContext,
            isMeta: true,
          }),
        )
      }

      return wrapMessagesInSystemReminder(messages)
    }
    // Note: 'teammate_mailbox' and 'team_context' are handled BEFORE switch
    // to avoid case label strings leaking into compiled output
    case 'token_usage':
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `Token usage: ${attachment.used}/${attachment.total}; ${attachment.remaining} remaining`,
          ),
          isMeta: true,
        }),
      ]
    case 'budget_usd':
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `USD budget: $${attachment.used}/$${attachment.total}; $${attachment.remaining} remaining`,
          ),
          isMeta: true,
        }),
      ]
    case 'output_token_usage': {
      const turnText =
        attachment.budget !== null
          ? `${formatNumber(attachment.turn)} / ${formatNumber(attachment.budget)}`
          : formatNumber(attachment.turn)
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `Output tokens \u2014 turn: ${turnText} \u00b7 session: ${formatNumber(attachment.session)}`,
          ),
          isMeta: true,
        }),
      ]
    }
    case 'hook_blocking_error':
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `${attachment.hookName} hook blocking error from command: "${attachment.blockingError.command}": ${attachment.blockingError.blockingError}`,
          ),
          isMeta: true,
        }),
      ]
    case 'hook_success':
      if (
        attachment.hookEvent !== 'SessionStart' &&
        attachment.hookEvent !== 'UserPromptSubmit'
      ) {
        return []
      }
      if (attachment.content === '') {
        return []
      }
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `${attachment.hookName} hook success: ${attachment.content}`,
          ),
          isMeta: true,
        }),
      ]
    case 'hook_additional_context': {
      if (attachment.content.length === 0) {
        return []
      }
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `${attachment.hookName} hook additional context: ${attachment.content.join('\n')}`,
          ),
          isMeta: true,
        }),
      ]
    }
    case 'hook_stopped_continuation':
      return [
        createUserMessage({
          content: wrapInSystemReminder(
            `${attachment.hookName} hook stopped continuation: ${attachment.message}`,
          ),
          isMeta: true,
        }),
      ]
    case 'compaction_reminder': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content:
            'Auto-compact is enabled. When the context window is nearly full, older messages will be automatically summarized so you can continue working seamlessly. There is no need to stop or rush \u2014 you have unlimited context through automatic compaction.',
          isMeta: true,
        }),
      ])
    }
    case 'context_efficiency': {
      return []
    }
    case 'date_change': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The date has changed. Today's date is now ${attachment.newDate}. DO NOT mention this to the user explicitly because they are already aware.`,
          isMeta: true,
        }),
      ])
    }
    case 'ultrathink_effort': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `The user has requested reasoning effort level: ${attachment.level}. Apply this to the current turn.`,
          isMeta: true,
        }),
      ])
    }
    case 'deferred_tools_delta': {
      const parts: string[] = []
      if (attachment.addedLines.length > 0) {
        parts.push(
          `${deferredToolsHeader(attachment.addedLines)}\n${attachment.addedLines.join('\n')}`,
        )
      }
      if (attachment.removedNames.length > 0) {
        parts.push(
          `The following deferred tools are no longer available (their MCP server disconnected). Do not search for them — ToolSearch will return no match:\n${attachment.removedNames.join('\n')}`,
        )
      }
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: parts.join('\n\n'), isMeta: true }),
      ])
    }
    case 'agent_listing_delta': {
      const parts: string[] = []
      if (attachment.addedLines.length > 0) {
        const header = attachment.isInitial
          ? 'Available agent types for the Agent tool:'
          : 'New agent types are now available for the Agent tool:'
        parts.push(`${header}\n${attachment.addedLines.join('\n')}`)
      }
      if (attachment.removedTypes.length > 0) {
        parts.push(
          `The following agent types are no longer available:\n${attachment.removedTypes.map(t => `- ${t}`).join('\n')}`,
        )
      }
      // No "launch them in one message" note: the Agent description says
      // that several calls in one message run in parallel.
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: parts.join('\n\n'), isMeta: true }),
      ])
    }
    case 'mcp_instructions_delta': {
      const parts: string[] = []
      if (attachment.addedBlocks.length > 0) {
        parts.push(
          `# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n${attachment.addedBlocks.join('\n\n')}`,
        )
      }
      if (attachment.removedNames.length > 0) {
        parts.push(
          `The following MCP servers have disconnected. Their instructions above no longer apply:\n${attachment.removedNames.join('\n')}`,
        )
      }
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: parts.join('\n\n'), isMeta: true }),
      ])
    }
    case 'claude_md_delta': {
      const removed = attachment.removedPaths ?? []
      if (attachment.addedContent.length === 0 && removed.length === 0) return []
      const header = attachment.isInitial
        ? 'Project memory (CLAUDE.md) — follow these conventions:'
        : attachment.partial
          ? 'Project memory (CLAUDE.md) was updated since last turn. Only the files below changed; the rest stands as announced before:'
          : 'Project memory (CLAUDE.md) was updated since last turn:'
      const gone = removed.length > 0 ? `No longer part of it: ${removed.join(', ')}` : ''
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: [header, attachment.addedContent, gone].filter(Boolean).join('\n\n'),
          isMeta: true,
        }),
      ])
    }
    case 'git_status_delta': {
      if (!attachment.content) return []
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: `As you answer the user's questions, you can use the following context:\n# gitStatus\n${attachment.content}`,
          isMeta: true,
        }),
      ])
    }
    case 'task_reconcile': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: buildTaskReconcileReminder(attachment),
          isMeta: true,
        }),
      ])
    }
    case 'env_delta': {
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: renderEnvDelta(attachment), isMeta: true }),
      ])
    }
    case 'stack_delta': {
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: attachment.content, isMeta: true }),
      ])
    }
    case 'todo_reminder_delta': {
      const parts: string[] = []
      if (attachment.isInitial && attachment.added.length > 0) {
        parts.push(
          `Current task list:\n${attachment.added
            .map(t => `- [${t.status}] ${t.text}`)
            .join('\n')}`,
        )
      } else {
        if (attachment.added.length > 0) {
          parts.push(
            `New tasks since last reminder:\n${attachment.added
              .map(t => `- [${t.status}] ${t.text}`)
              .join('\n')}`,
          )
        }
        if (attachment.statusChanged.length > 0) {
          parts.push(
            `Task status changes:\n${attachment.statusChanged
              .map(
                t =>
                  `- ${t.text} (${t.priorStatus} -> ${t.newStatus})`,
              )
              .join('\n')}`,
          )
        }
        if (attachment.removedIds.length > 0) {
          parts.push(
            `Tasks removed since last reminder:\n${attachment.removedIds
              .map(id => `- ${id}`)
              .join('\n')}`,
          )
        }
      }
      if (parts.length === 0) return []
      // The reminder used to be a pure state dump — it showed the list and
      // asked for nothing, so a model that had drifted just read it and
      // carried on. Ask, but only while something is still open; on a finished
      // list this is noise. No tool name: this attachment is shared with the
      // legacy TodoWrite path, and no "don't mention this" either — that
      // pairing is what made an earlier reminder read as prompt injection.
      if (attachment.snapshot.some(item => item.status !== 'completed')) {
        parts.push(
          'Keep this list current as you work: mark an item in progress when you start it and completed when you finish.',
        )
      }
      return wrapMessagesInSystemReminder([
        createUserMessage({ content: parts.join('\n\n'), isMeta: true }),
      ])
    }
    case 'companion_intro': {
      return wrapMessagesInSystemReminder([
        createUserMessage({
          content: companionIntroText(attachment.name, attachment.species),
          isMeta: true,
        }),
      ])
    }
    case 'already_read_file':
    case 'command_permissions':
    case 'edited_image_file':
    case 'hook_cancelled':
    case 'hook_error_during_execution':
    case 'hook_non_blocking_error':
    case 'hook_system_message':
    case 'structured_output':
    case 'hook_permission_decision':
      return []
  }

  // Handle legacy attachments that were removed
  // IMPORTANT: if you remove an attachment type from normalizeAttachmentForAPI, make sure
  // to add it here to avoid errors from old --resume'd sessions that might still have
  // these attachment types.
  const LEGACY_ATTACHMENT_TYPES = [
    'autocheckpointing',
    'background_task_status',
    'todo',
    'task_progress', // removed in PR #19337
    'ultramemory', // removed in PR #23596
    // The per-turn relevance recall (findRelevantMemories) is gone; sessions
    // recorded while it was on still carry its attachment on --resume.
    'relevant_memories',
  ]
  if (LEGACY_ATTACHMENT_TYPES.includes((attachment as { type: string }).type)) {
    return []
  }

  logAntError(
    'normalizeAttachmentForAPI',
    new Error(
      `Unknown attachment type: ${(attachment as { type: string }).type}`,
    ),
  )
  return []
}
function createToolResultMessage<Output>(
  tool: Tool<AnyObject, Output>,
  toolUseResult: Output,
): UserMessage {
  try {
    const result = tool.mapToolResultToToolResultBlockParam(toolUseResult, '1')

    // If the result contains image content blocks, preserve them as is
    if (
      Array.isArray(result.content) &&
      result.content.some(block => block.type === 'image')
    ) {
      return createUserMessage({
        content: result.content as ContentBlockParam[],
        isMeta: true,
      })
    }

    // For string content, use raw string — jsonStringify would escape \n→\\n,
    // wasting ~1 token per newline (a 2000-line @-file = ~1000 wasted tokens).
    // Keep jsonStringify for array/object content where structure matters.
    const contentStr =
      typeof result.content === 'string'
        ? result.content
        : jsonStringify(result.content)
    return createRenderedToolResultMessage(tool.name, contentStr)
  } catch {
    return createUserMessage({
      content: `Result of calling the ${tool.name} tool: Error`,
      isMeta: true,
    })
  }
}

function createRenderedToolResultMessage(
  toolName: string,
  content: string,
): UserMessage {
  return createUserMessage({
    content: `Result of calling the ${toolName} tool:\n${content}`,
    isMeta: true,
  })
}

function createToolUseMessage(
  toolName: string,
  input: { [key: string]: string | number },
): UserMessage {
  return createUserMessage({
    content: `Called the ${toolName} tool with the following input: ${jsonStringify(input)}`,
    isMeta: true,
  })
}
