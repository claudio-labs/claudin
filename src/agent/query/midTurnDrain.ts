/**
 * What a tool round hands the model from the command queue, in one place.
 *
 * After each tool round the loop drains the queue into attachments
 * (query.ts): task notices, Monitor events and prompts typed meanwhile reach
 * the model in the same turn. WaitFor asks the same question while it polls,
 * so a wait ends when there is something to deliver instead of blocking it —
 * on 2026-11-28 a main thread sat 36 minutes in three waits after the
 * background agents it waited on had ended, because nothing reaches the model
 * while a tool runs.
 */
import { getCommandsByMaxPriority, isSlashCommand } from 'src/agent/messageQueueManager.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js'

export type DrainThread = {
  isMainThread: boolean
  agentId: AgentId | undefined
}

const INLINE_NOTIFICATION_MODES: ReadonlySet<string> = new Set(['prompt', 'task-notification'])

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

/** Whether the next tool round would hand `thread` something to read. */
export function hasMidTurnNotice(thread: DrainThread): boolean {
  return getCommandsByMaxPriority('next').some(
    cmd => drainsMidTurn(cmd, thread) && isInlineNotificationMode(cmd.mode),
  )
}
