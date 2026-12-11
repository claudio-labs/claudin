/**
 * What this process is doing in its current session: whether a model turn is
 * running, how many background agents are, and what the session has cost.
 * The session list shows it for the current row here, and other instances
 * read it from the PID record (hooks/useSessionPresence.ts).
 */
import { getTotalCostUSD, isTurnActive } from 'src/platform/bootstrap/state.js'
import { isMainSessionTask } from 'src/agent/tasks/LocalMainSessionTask.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'

export type SessionPresence = {
  turnActive: boolean
  runningAgents: number
  costUSD: number
}

/**
 * The running agents that are this session's, which a switch away stops
 * unless told to keep them. A turn kept running from a session left earlier
 * (B in /resume) is a main-session task and that session's own.
 */
export function runningSessionAgentIds(tasks: AppState['tasks']): string[] {
  return Object.entries(tasks)
    .filter(
      ([, task]) =>
        task.type === 'local_agent' && task.status === 'running' && !isMainSessionTask(task),
    )
    .map(([taskId]) => taskId)
}

export function countRunningAgents(tasks: AppState['tasks']): number {
  return runningSessionAgentIds(tasks).length
}

export function readSessionPresence(tasks: AppState['tasks']): SessionPresence {
  return {
    turnActive: isTurnActive(),
    runningAgents: countRunningAgents(tasks),
    costUSD: getTotalCostUSD(),
  }
}

/** Equal as the list shows it: the cost to the cent. */
export function samePresence(a: SessionPresence, b: SessionPresence): boolean {
  return (
    a.turnActive === b.turnActive &&
    a.runningAgents === b.runningAgents &&
    Math.round(a.costUSD * 100) === Math.round(b.costUSD * 100)
  )
}
