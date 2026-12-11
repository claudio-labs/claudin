/**
 * The REPL's running turn, which a session switch can hand to a background
 * task instead of stopping it: B in /resume's confirmation, "keep it running"
 * in /new.
 *
 * The hand-over used to abort the turn and start a new query from the
 * messages it had so far. The abort killed the tool the turn was running (a
 * build, a test run, a sub-agent), the new query sent `[Tool result missing
 * due to internal error]` in its place (ensureToolResultPairing), and the model
 * wrapped up: a `sleep 45` kept running finished 7 s after the switch
 * (2026-12-10). Now the same query goes on. onQuery routes what it yields to
 * the task from the moment of the hand-over, and the foreground is freed at
 * once, the way Esc frees it.
 */
import type { query } from 'src/agent/query.js'

/** One thing the turn's query yields. */
export type TurnEvent = ReturnType<typeof query> extends AsyncGenerator<infer E, unknown, unknown> ? E : never

/** Where a handed-over turn's events go. */
export type TurnSink = {
  push(event: TurnEvent): void
  /** The turn ended; `error` when its query threw. */
  end(error?: unknown): void
}

export type ForegroundTurn = {
  /**
   * The turn that now owns the query guard. `release` frees the foreground
   * (the guard, the turn clock, the loading state, Esc) once it is handed over.
   */
  begin(generation: number, abortController: AbortController, release: () => void): void
  /** The sink a handed-over turn yields to; undefined while the REPL has it. */
  sinkFor(generation: number): TurnSink | undefined
  /**
   * Hands the running turn to the sink `adopt` makes from its controller.
   * False when no turn runs, or the one that did was cancelled.
   */
  handOff(adopt: (abortController: AbortController) => TurnSink): boolean
  /** The turn ended. True when it had been handed over: its sink is told. */
  end(generation: number, error?: unknown): boolean
}

export function createForegroundTurn(): ForegroundTurn {
  let running:
    | { generation: number; abortController: AbortController; release: () => void }
    | undefined
  // A handed-over turn goes on yielding while newer turns run in front.
  const handedOver = new Map<number, TurnSink>()

  return {
    begin(generation, abortController, release) {
      running = { generation, abortController, release }
    },

    sinkFor(generation) {
      return handedOver.get(generation)
    },

    handOff(adopt) {
      const turn = running
      if (!turn || turn.abortController.signal.aborted) return false
      running = undefined
      handedOver.set(turn.generation, adopt(turn.abortController))
      turn.release()
      return true
    },

    end(generation, error) {
      if (running?.generation === generation) running = undefined
      const sink = handedOver.get(generation)
      if (!sink) return false
      handedOver.delete(generation)
      sink.end(error)
      return true
    },
  }
}

/** This process's: one REPL, one turn in front. */
export const foregroundTurn = createForegroundTurn()
