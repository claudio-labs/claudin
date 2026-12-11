/**
 * LocalMainSessionTask - Handles backgrounding the main session query.
 *
 * When a session switch keeps the running turn (B in /resume, "keep it
 * running" in /new), the turn is "backgrounded":
 * - The query continues running in the background
 * - The UI moves on to the session switched to
 * - A notification is sent when the query completes
 *
 * This reuses the LocalAgentTask state structure since the behavior is similar.
 */

import type { UUID } from 'crypto'
import { randomInt } from 'crypto'
import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TOOL_USE_ID_TAG,
} from 'src/shared/constants/xml.js'
import type { TurnSink } from 'src/agent/repl/controllers/turnHandoff.js'
import { roughTokenCountEstimation } from 'src/shared/tokenEstimation.js'
import type { SetAppState } from 'src/agent/Task.js'
import { createTaskStateBase } from 'src/agent/Task.js'
import type {
  AgentDefinition,
  CustomAgentDefinition,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import { asAgentId } from 'src/shared/types/ids.js'
import type { Message } from 'src/shared/types/message.js'
import { createAbortController } from 'src/shared/abortController.js'
import { registerCleanup } from 'src/shared/cleanupRegistry.js'
import { logForDebugging } from 'src/shared/debug.js'
import { logError } from 'src/shared/log.js'
import { enqueuePendingNotification } from 'src/agent/messageQueueManager.js'
import { emitTaskTerminatedSdk } from 'src/agent/sdkEventQueue.js'
import {
  getAgentTranscriptPath,
  recordSidechainTranscript,
} from 'src/sessions/sessionStorage.js'
import {
  evictTaskOutput,
  getTaskOutputPath,
  initTaskOutputAsSymlink,
} from 'src/agent/tasks/diskOutput.js'
import { registerTask, updateTaskState } from 'src/agent/tasks/framework.js'
import type { LocalAgentTaskState } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'

// Main session tasks use LocalAgentTaskState with agentType='main-session'
export type LocalMainSessionTaskState = LocalAgentTaskState & {
  agentType: 'main-session'
}

/**
 * Default agent definition for main session tasks when no agent is specified.
 */
const DEFAULT_MAIN_SESSION_AGENT: CustomAgentDefinition = {
  agentType: 'main-session',
  whenToUse: 'Main session query',
  source: 'userSettings',
  getSystemPrompt: () => '',
}

/**
 * Generate a unique task ID for main session tasks.
 * Uses 's' prefix to distinguish from agent tasks ('a' prefix).
 */
const TASK_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

function generateMainSessionTaskId(): string {
  let id = 's'
  for (let i = 0; i < 8; i++) {
    id += TASK_ID_ALPHABET[randomInt(TASK_ID_ALPHABET.length)]!
  }
  return id
}

/**
 * Register a backgrounded main session task.
 * Called when the user backgrounds the current session query.
 *
 * @param description - Description of the task
 * @param setAppState - State setter function
 * @param mainThreadAgentDefinition - Optional agent definition if running with --agent
 * @param existingAbortController - Optional abort controller to reuse (for backgrounding an active query)
 * @returns Object with task ID and abort signal for stopping the background query
 */
export function registerMainSessionTask(
  description: string,
  setAppState: SetAppState,
  mainThreadAgentDefinition?: AgentDefinition,
  existingAbortController?: AbortController,
): { taskId: string; abortSignal: AbortSignal } {
  const taskId = generateMainSessionTaskId()

  // Link output to an isolated per-task transcript file (same layout as
  // sub-agents). Do NOT use getTranscriptPath() — that's the main session's
  // file, and writing there from a background query after /clear would corrupt
  // the post-clear conversation. The isolated path lets this task survive
  // /clear: the symlink re-link in clearConversation handles session ID changes.
  void initTaskOutputAsSymlink(
    taskId,
    getAgentTranscriptPath(asAgentId(taskId)),
  )

  // Use the existing abort controller if provided (important for backgrounding an active query)
  // This ensures that aborting the task will abort the actual query
  const abortController = existingAbortController ?? createAbortController()

  const unregisterCleanup = registerCleanup(async () => {
    // Clean up on process exit
    setAppState(prev => {
      const { [taskId]: removed, ...rest } = prev.tasks
      return { ...prev, tasks: rest }
    })
  })

  // Use provided agent definition or default
  const selectedAgent = mainThreadAgentDefinition ?? DEFAULT_MAIN_SESSION_AGENT

  // Create task state - already backgrounded since this is called when user backgrounds
  const taskState: LocalMainSessionTaskState = {
    ...createTaskStateBase(taskId, 'local_agent', description),
    type: 'local_agent',
    status: 'running',
    agentId: taskId,
    prompt: description,
    selectedAgent,
    agentType: 'main-session',
    abortController,
    unregisterCleanup,
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true, // Already backgrounded
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
  }

  logForDebugging(
    `[LocalMainSessionTask] Registering task ${taskId} with description: ${description}`,
  )
  registerTask(taskState, setAppState)

  // Verify task was registered by checking state
  setAppState(prev => {
    const hasTask = taskId in prev.tasks
    logForDebugging(
      `[LocalMainSessionTask] After registration, task ${taskId} exists in state: ${hasTask}`,
    )
    return prev
  })

  return { taskId, abortSignal: abortController.signal }
}

/**
 * Complete the main session task and send notification.
 * Called when the backgrounded query finishes.
 */
export function completeMainSessionTask(
  taskId: string,
  success: boolean,
  setAppState: SetAppState,
): void {
  let wasBackgrounded = true
  let toolUseId: string | undefined

  updateTaskState<LocalMainSessionTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task
    }

    // Track if task was backgrounded (for notification decision)
    wasBackgrounded = task.isBackgrounded ?? true
    toolUseId = task.toolUseId

    task.unregisterCleanup?.()

    return {
      ...task,
      status: success ? 'completed' : 'failed',
      endTime: Date.now(),
      messages: task.messages?.length ? [task.messages.at(-1)!] : undefined,
    }
  })

  void evictTaskOutput(taskId)

  // Only send notification if task is still backgrounded (not foregrounded)
  // If foregrounded, user is watching it directly - no notification needed
  if (wasBackgrounded) {
    enqueueMainSessionNotification(
      taskId,
      'Background session',
      success ? 'completed' : 'failed',
      setAppState,
      toolUseId,
    )
  } else {
    // Foregrounded: no XML notification (TUI user is watching), but SDK
    // consumers still need to see the task_started bookend close.
    // Set notified so evictTerminalTask/generateTaskAttachments eviction
    // guards pass; the backgrounded path sets this inside
    // enqueueMainSessionNotification's check-and-set.
    updateTaskState<LocalMainSessionTaskState>(taskId, setAppState, task => ({ ...task, notified: true }))
    emitTaskTerminatedSdk(taskId, success ? 'completed' : 'failed', {
      toolUseId,
      summary: 'Background session',
    })
  }
}

/**
 * Enqueue a notification about the backgrounded session completing.
 */
function enqueueMainSessionNotification(
  taskId: string,
  description: string,
  status: 'completed' | 'failed',
  setAppState: SetAppState,
  toolUseId?: string,
): void {
  // Atomically check and set notified flag to prevent duplicate notifications.
  let shouldEnqueue = false
  updateTaskState<LocalMainSessionTaskState>(taskId, setAppState, task => {
    if (task.notified) {
      return task
    }
    shouldEnqueue = true
    return { ...task, notified: true }
  })

  if (!shouldEnqueue) {
    return
  }

  const summary =
    status === 'completed'
      ? `Background session "${description}" completed`
      : `Background session "${description}" failed`

  const toolUseIdLine = toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''

  const outputPath = getTaskOutputPath(taskId)
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${summary}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`

  enqueuePendingNotification({ value: message, mode: 'task-notification' })
}


/**
 * Check if a task is a main session task (vs a regular agent task).
 */
export function isMainSessionTask(
  task: unknown,
): task is LocalMainSessionTaskState {
  if (
    typeof task !== 'object' ||
    task === null ||
    !('type' in task) ||
    !('agentType' in task)
  ) {
    return false
  }
  return (
    task.type === 'local_agent' &&
    (task as LocalMainSessionTaskState).agentType === 'main-session'
  )
}

// Max recent activities to keep for display
const MAX_RECENT_ACTIVITIES = 5

type ToolActivity = {
  toolName: string
  input: Record<string, unknown>
}

/**
 * Hands the REPL's running turn to a background task (turnHandoff.ts). The
 * query goes on where it is, the tool it is running included, and stopping
 * the task aborts the turn through the controller the turn started with.
 * What the turn yields from here on is written to the task's own transcript,
 * never to the session's.
 */
export function adoptMainSessionTurn({
  messages,
  abortController,
  description,
  setAppState,
  agentDefinition,
}: {
  messages: Message[]
  abortController: AbortController
  description: string
  setAppState: SetAppState
  agentDefinition?: AgentDefinition
}): TurnSink {
  const { taskId } = registerMainSessionTask(
    description,
    setAppState,
    agentDefinition,
    abortController,
  )

  // Persist the conversation so far to the task's isolated transcript so
  // TaskOutput shows context immediately. What the turn yields next is
  // written incrementally below.
  void recordSidechainTranscript(messages, taskId).catch(err =>
    logForDebugging(`bg-session initial transcript write failed: ${err}`),
  )

  const bgMessages: Message[] = [...messages]
  const recentActivities: ToolActivity[] = []
  let toolCount = 0
  let tokenCount = 0
  let lastRecordedUuid: UUID | null = messages.at(-1)?.uuid ?? null
  let stopped = false

  // Stopped, not completed. chat:killAgents already marked it notified and
  // emitted; a stop from TaskStop or the tasks panel did not.
  function stop(): void {
    stopped = true
    let alreadyNotified = false
    updateTaskState<LocalMainSessionTaskState>(taskId, setAppState, task => {
      alreadyNotified = task.notified === true
      return alreadyNotified ? task : { ...task, notified: true }
    })
    if (!alreadyNotified) {
      emitTaskTerminatedSdk(taskId, 'stopped', {
        summary: description,
      })
    }
  }

  return {
    push(event) {
      if (stopped) return
      if (abortController.signal.aborted) {
        stop()
        return
      }

      if (
        event.type !== 'user' &&
        event.type !== 'assistant' &&
        event.type !== 'system'
      ) {
        return
      }

      bgMessages.push(event)

      // Per-message write (matches runAgent.ts pattern) — gives live
      // TaskOutput progress and keeps the transcript file current even if
      // /clear re-links the symlink mid-run.
      void recordSidechainTranscript([event], taskId, lastRecordedUuid).catch(
        err => logForDebugging(`bg-session transcript write failed: ${err}`),
      )
      lastRecordedUuid = event.uuid

      if (event.type === 'assistant') {
        for (const block of event.message.content) {
          if (block.type === 'text') {
            tokenCount += roughTokenCountEstimation(block.text)
          } else if (block.type === 'tool_use') {
            toolCount++
            const activity: ToolActivity = {
              toolName: block.name,
              input: block.input as Record<string, unknown>,
            }
            recentActivities.push(activity)
            if (recentActivities.length > MAX_RECENT_ACTIVITIES) {
              recentActivities.shift()
            }
          }
        }
      }

      setAppState(prev => {
        const task = prev.tasks[taskId]
        if (!task || task.type !== 'local_agent') return prev
        const prevProgress = task.progress
        if (
          prevProgress?.tokenCount === tokenCount &&
          prevProgress.toolUseCount === toolCount &&
          task.messages === bgMessages
        ) {
          return prev
        }
        return {
          ...prev,
          tasks: {
            ...prev.tasks,
            [taskId]: {
              ...task,
              progress: {
                tokenCount,
                toolUseCount: toolCount,
                recentActivities:
                  prevProgress?.toolUseCount === toolCount
                    ? prevProgress.recentActivities
                    : [...recentActivities],
              },
              messages: bgMessages,
            },
          },
        }
      })
    },

    end(error) {
      if (stopped) return
      if (abortController.signal.aborted) {
        stop()
        return
      }
      if (error !== undefined) logError(error)
      completeMainSessionTask(taskId, error === undefined, setAppState)
    },
  }
}
