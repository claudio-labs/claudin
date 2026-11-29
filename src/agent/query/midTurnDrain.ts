/**
 * What a tool round hands the model besides the tool results, in one place:
 * query.ts drains it, pipeline.ts renders it, and WaitFor ends a wait when
 * there is some.
 */
import { getCommandsByMaxPriority, isSlashCommand } from 'src/agent/messageQueueManager.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js'
import type { AppState } from 'src/terminal/state/AppState.js'

export type DrainThread = {
  isMainThread: boolean
  agentId: AgentId | undefined
}

/**
 * The thread a tool runs in, from its context's agentId. query.ts tells the
 * main thread by querySource instead; every other loop runs in a context
 * createSubagentContext gave an agentId, so the two agree.
 */
export function drainThreadOf(agentId: AgentId | undefined): DrainThread {
  return { isMainThread: agentId === undefined, agentId }
}

const INLINE_NOTIFICATION_MODES: ReadonlySet<QueuedCommand['mode']> = new Set([
  'prompt',
  'task-notification',
])

/**
 * The modes a drain turns into attachments. Any other mode it takes stays
 * queued until the turn ends, so a check that counted it would answer "yes"
 * on every poll — the 0 ms wake loop Claude Code's Sleep once had.
 */
export function isInlineNotificationMode(mode: QueuedCommand['mode']): boolean {
  return INLINE_NOTIFICATION_MODES.has(mode)
}

/**
 * Whether `thread`'s drain takes `cmd`. Slash commands go through
 * processSlashCommand after the turn. The main thread takes what no agent is
 * addressed by; a sub-agent only the task notices addressed to it, never user
 * prompts, even if someone stamps an agentId on one.
 */
export function drainsMidTurn(cmd: QueuedCommand, thread: DrainThread): boolean {
  if (isSlashCommand(cmd)) return false
  if (thread.isMainThread) return cmd.agentId === undefined
  return cmd.mode === 'task-notification' && cmd.agentId === thread.agentId
}

/**
 * Whether the next tool round would hand `thread` something to read: a queued
 * notice or prompt, or a message sent to a sub-agent (SendMessage, a prompt
 * typed in its view), which waits on its task in AppState, not in the queue
 * (pipeline.ts getAgentPendingMessageAttachments).
 */
export function hasMidTurnNotice(
  thread: DrainThread,
  getAppState?: () => Pick<AppState, 'tasks'>,
): boolean {
  const queued = getCommandsByMaxPriority('next').some(
    cmd => drainsMidTurn(cmd, thread) && isInlineNotificationMode(cmd.mode),
  )
  if (queued || thread.agentId === undefined || !getAppState) return queued
  const task = getAppState().tasks[thread.agentId]
  return task?.type === 'local_agent' && task.pendingMessages.length > 0
}
