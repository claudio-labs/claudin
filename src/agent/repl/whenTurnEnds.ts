import type { QueryGuard } from 'src/agent/QueryGuard.js'

/**
 * Runs `apply` at once when no turn is running, or the moment the running
 * one ends.
 *
 * For what reaches the REPL's message array from outside a turn — a local
 * command's transcript lines. That array seeds the next turn's request, and a
 * running turn has sent everything before its tail and will add more after
 * it: a message appended now sits between the two, so the next turn changes a
 * message its requests already sent and the prompt cache is written again from
 * there (dbda1102, 2026-12-15: one /remote-control during a turn, 668,236
 * tokens). Held until the turn ends, it is an append.
 *
 * The guard notifies synchronously inside end() and forceEnd(), so what was
 * held lands before the queue processor can start the next turn; two holds
 * land in the order they were made.
 */
export function whenTurnEnds(guard: Pick<QueryGuard, 'isActive' | 'subscribe'>, apply: () => void): void {
  if (!guard.isActive) {
    apply()
    return
  }
  const unsubscribe = guard.subscribe(() => {
    if (guard.isActive) return
    unsubscribe()
    apply()
  })
}
