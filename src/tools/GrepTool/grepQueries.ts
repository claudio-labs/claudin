/**
 * Several searches in one Grep call: `queries`, each a pattern with its own
 * path and glob. In the 12-13..18 census half the greps run through Bash
 * chained two or more (51% | 54%), and 511 | 367 of them were several
 * (pattern, path) pairs that one Grep, with one pattern, could not take.
 *
 * Each query is the Grep the call would make with that pattern — the call's
 * other parameters, the query's path and glob or else the call's — run by the
 * tool's own call() and rendered by its own mapper, so a query reads exactly
 * as that Grep would, under a header of its own.
 *
 * Read once at load, as the schema it changes must stay put for the session
 * (a schema that changed mid-session would rewrite the cached tools array);
 * CLAUDIN_GREP_QUERIES=0 restores the one-pattern schema byte for byte.
 */
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'

export function grepQueriesEnabledAtLoad(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_GREP_QUERIES)
}

export const MIN_GREP_QUERIES = 2
export const MAX_GREP_QUERIES = 10

export type GrepQuery = { pattern: string; path?: string; glob?: string }

type QueriesInput = {
  pattern?: string
  path?: string
  glob?: string
  queries?: GrepQuery[]
}

/** The one Grep a query stands for: its pattern, its path and glob or else the call's, and every other parameter of the call. */
export function queryInput<T extends QueriesInput>(
  input: T,
  query: GrepQuery,
): Omit<T, 'queries'> & { pattern: string } {
  const { queries: _queries, ...rest } = input
  const path = query.path ?? input.path
  const glob = query.glob ?? input.glob
  return {
    ...rest,
    pattern: query.pattern,
    ...(path !== undefined && { path }),
    ...(glob !== undefined && { glob }),
  }
}

export const NO_PATTERN_MESSAGE = 'Grep needs pattern, or queries to run several searches.'

/** What the schema leaves to validateInput: exactly one of pattern and queries. Null when the shape is fine. */
export function queriesShapeRefusal(input: QueriesInput): string | null {
  if (input.pattern !== undefined && input.queries !== undefined) {
    return 'Give pattern or queries, not both.'
  }
  if (input.pattern === undefined && input.queries === undefined) return NO_PATTERN_MESSAGE
  return null
}

/** The header a query's section goes under: its pattern, where it looked, and what it kept. */
export function queryHeader(query: { pattern: string; path?: string; glob?: string }): string {
  const where = query.path !== undefined ? ` in ${query.path}` : ''
  const kept = query.glob !== undefined ? ` (glob ${query.glob})` : ''
  return `==> ${query.pattern}${where}${kept} <==`
}

/** Every pattern an input searches for: its own, or each query's. */
export function patternsOf(input: QueriesInput): string[] {
  if (input.queries !== undefined) return input.queries.map(query => query.pattern)
  return input.pattern !== undefined ? [input.pattern] : []
}
