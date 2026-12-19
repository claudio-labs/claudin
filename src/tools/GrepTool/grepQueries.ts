/**
 * Several searches in one Grep call: `queries`, each a pattern with its own
 * path and glob. In the 12-13..18 census half the greps run through Bash
 * chained two or more (51% | 54%), and 511 | 367 of them were several
 * (pattern, path) pairs that one Grep, with one pattern, could not take.
 *
 * Each query is the Grep the call would make with that pattern — the call's
 * other parameters, the query's path and glob or else the call's — run by the
 * tool's own call() and rendered by its own mapper, so a query reads exactly
 * as that Grep would, under a header of its own. To every hook the call is
 * those Greps (grepHookUnits), as the batch Read is the Reads it makes.
 *
 * Read once at load, as the schema it changes must stay put for the session
 * (a schema that changed mid-session would rewrite the cached tools array);
 * CLAUDIN_GREP_QUERIES=0 restores the one-pattern schema byte for byte.
 */
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import type { HookUnits } from 'src/tools/toolResult.js'

export function grepQueriesEnabledAtLoad(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_GREP_QUERIES)
}

export const MIN_GREP_QUERIES = 2
/**
 * 99.8% of the grep chains in the 12-13..18 census had 20 or fewer (10 took
 * 98.0%). The result stays one Grep's size however many there are: the
 * queries share it (runQueries in GrepTool.ts).
 */
export const MAX_GREP_QUERIES = 20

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

/** How a message names one search: its pattern, where it looked, and what it kept. */
export function queryLabel(query: { pattern: string; path?: string; glob?: string }): string {
  const where = query.path !== undefined ? ` in ${query.path}` : ''
  const kept = query.glob !== undefined ? ` (glob ${query.glob})` : ''
  return `"${query.pattern}"${where}${kept}`
}

/** The header a query's section goes under. */
export function queryHeader(query: { pattern: string; path?: string; glob?: string }): string {
  const where = query.path !== undefined ? ` in ${query.path}` : ''
  const kept = query.glob !== undefined ? ` (glob ${query.glob})` : ''
  return `==> ${query.pattern}${where}${kept} <==`
}

/** The last line of a result whose queries did not all fit in its budget: the ones to run again. */
export function notShownNote(budgetChars: number, left: readonly { pattern: string; path?: string; glob?: string }[]): string {
  return [
    `${NOT_SHOWN_PREFIX}${budgetChars.toLocaleString('en-US')} chars this call returns; run them in another call:`,
    ...left.map(query => `- ${queryLabel(query)}`),
  ].join('\n')
}

/**
 * Every pattern an input searches for: its own, or each query's. Read
 * defensively, as the readers of a transcript hand in the model's own input.
 */
export function patternsOf(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const { pattern, queries } = input as { pattern?: unknown; queries?: unknown }
  if (Array.isArray(queries)) {
    return queries.flatMap(query => {
      const own = (query as { pattern?: unknown } | null)?.pattern
      return typeof own === 'string' ? [own] : []
    })
  }
  return typeof pattern === 'string' ? [pattern] : []
}

const QUERY_HEADER_RE = /^==> .* <==$/
const NOT_SHOWN_PREFIX = 'Not shown — past the '

/**
 * A several-query result cut back into its queries' sections, in query
 * order: the text under each header. The queries named as not shown have
 * none. A matching line never reads as a header: in content mode it starts
 * with its path or line number.
 */
export function splitQuerySections(text: string): string[] {
  const sections: string[] = []
  let current: string[] | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith(NOT_SHOWN_PREFIX)) break
    if (QUERY_HEADER_RE.test(line)) {
      if (current) sections.push(current.join('\n').trimEnd())
      current = []
    } else {
      current?.push(line)
    }
  }
  if (current) sections.push(current.join('\n').trimEnd())
  return sections
}

/**
 * A call of several searches as its hooks see it: one unit per query, the
 * Grep it stands for. A hook that changes a unit's pattern, path or glob
 * changes that query; any other change applies to every search of the call
 * and cannot be carried for one, so it is refused, naming the search.
 */
export function grepHookUnits(input: QueriesInput & Record<string, unknown>): HookUnits | undefined {
  const { queries } = input
  if (queries === undefined) return undefined
  const inputs = queries.map(query => queryInput(input, query) as Record<string, unknown>)
  const label = (index: number): string => {
    const unit = inputs[index]
    return unit ? queryLabel(unit as GrepQuery) : ''
  }
  return {
    inputs,
    label,
    merge: updated => {
      const wanted = inputs.map((unit, i) => updated[i] ?? unit)
      if (wanted.every((unit, i) => sameSearch(unit, inputs[i]!))) return { input }
      // Each query as the hooks want it: a path or glob a query did not name
      // stays the call's, unless the hook moved it.
      const merged = {
        ...input,
        queries: wanted.map((unit, i) => {
          const original = queries[i]!
          const path = unit.path as string | undefined
          const glob = unit.glob as string | undefined
          return {
            pattern: unit.pattern as string,
            ...(path !== undefined && (original.path !== undefined || path !== input.path) && { path }),
            ...(glob !== undefined && (original.glob !== undefined || glob !== input.glob) && { glob }),
          }
        }),
      }
      const changed = wanted.flatMap((unit, i) =>
        sameSearch(queryInput(merged, merged.queries[i]!) as Record<string, unknown>, unit) ? [] : [i],
      )
      const [first] = changed
      if (first === undefined) return { input: merged }
      return {
        refusal: `A hook changed the search ${label(first)} in a way one search of several cannot carry — run it in a Grep of its own.`,
      }
    },
  }
}

function sameSearch(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false
  }
  return true
}
