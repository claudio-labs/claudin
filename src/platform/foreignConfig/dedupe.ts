/**
 * One copy of each thing, when a project carries the same config for several
 * agents.
 *
 * Repos that serve more than one agent link or copy the same skill and rule
 * into each agent's directory. Three cases, and the rules for them:
 *
 * - **Link** (paths of different origins, one realpath): the entry that IS the
 *   file wins, so a `.claudin/skills/x -> ../../.claude/skills/x` loads as
 *   Claude Code's skill and gets its variables translated; if none is, the
 *   first does. Entries of the winner's origin stay for the loader to decide
 *   between, as it did before foreign dirs existed, so a project with only
 *   `.claudin/` is untouched.
 * - **Copy** (same bytes, any name): a foreign entry identical to one already
 *   kept is dropped. Claudin's own entries are never compared with each other.
 * - **Shadow** (same name at the same level): Claudin's own wins, then the
 *   vendor-neutral `.agents/`, then the agent listed first in the registry.
 */
import { createHash } from 'crypto'

import { NEUTRAL_ORIGIN, type Origin } from 'src/platform/foreignConfig/inPlace.js'
import { FOREIGN_AGENT_IDS } from 'src/platform/import/types.js'
import { logForDebugging } from 'src/shared/debug.js'

export type DedupeEntry<T> = {
  item: T
  origin: Origin
  /** The path the loader reached it by. */
  path: string
  /** Its realpath, or null when it could not be resolved. */
  identity: string | null
  /** A digest of its content, or null when there is none to compare. */
  hash?: string | null
}

export type ShadowEntry<T> = {
  item: T
  origin: Origin
  path: string
  /** The project directory the entry belongs to. */
  level: string
  /** The name it is found by: a skill or agent name, a rule's relative path. */
  key: string
}

type DroppedReason = 'link' | 'copy' | 'shadow'

export type Dropped<E> = {
  entry: E
  reason: DroppedReason
  /** The path of the entry that was kept instead. */
  keptPath: string
}

export type DedupeResult<E> = { kept: E[]; dropped: Dropped<E>[] }

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function rank(origin: Origin): number {
  if (origin === undefined) return -2
  if (origin === NEUTRAL_ORIGIN) return -1
  return FOREIGN_AGENT_IDS.indexOf(origin)
}

function drop<E extends { path: string }>(
  entry: E,
  reason: DroppedReason,
  kept: { path: string },
): Dropped<E> {
  logForDebugging(`[foreign-config] ${reason}: ${entry.path} (kept ${kept.path})`)
  return { entry, reason, keptPath: kept.path }
}

/**
 * Collapses links and copies. What is kept keeps its order, so the loaders'
 * "first one wins" is unchanged for everything that was not a duplicate.
 */
export function dedupeForeign<T>(
  entries: readonly DedupeEntry<T>[],
): DedupeResult<DedupeEntry<T>> {
  const groups = new Map<string, DedupeEntry<T>[]>()
  for (const entry of entries) {
    if (entry.identity === null) continue
    const group = groups.get(entry.identity) ?? []
    group.push(entry)
    groups.set(entry.identity, group)
  }

  const dropped: Dropped<DedupeEntry<T>>[] = []
  const chosen: DedupeEntry<T>[] = []
  for (const entry of entries) {
    const group = entry.identity === null ? [] : groups.get(entry.identity)!
    if (new Set(group.map(e => e.origin)).size > 1) {
      const winner = group.find(e => e.path === e.identity) ?? group[0]!
      if (entry.origin !== winner.origin) {
        dropped.push(drop(entry, 'link', winner))
        continue
      }
    }
    chosen.push(entry)
  }

  // Claudin's own entries are registered first, so a foreign copy loses to
  // one of ours wherever in the walk either of them sits.
  const byHash = new Map<string, DedupeEntry<T>>()
  for (const entry of chosen) {
    if (entry.origin === undefined && entry.hash && !byHash.has(entry.hash)) {
      byHash.set(entry.hash, entry)
    }
  }

  const kept: DedupeEntry<T>[] = []
  for (const entry of chosen) {
    if (entry.origin !== undefined && entry.hash) {
      const same = byHash.get(entry.hash)
      if (same) {
        dropped.push(drop(entry, 'copy', same))
        continue
      }
      byHash.set(entry.hash, entry)
    }
    kept.push(entry)
  }

  return { kept, dropped }
}

/**
 * Drops a foreign entry whose name an entry of higher rank already has at the
 * same level. Entries of the same origin are left alone; the loaders already
 * decide between those.
 */
export function dropShadowed<T>(
  entries: readonly ShadowEntry<T>[],
): DedupeResult<ShadowEntry<T>> {
  const best = new Map<string, ShadowEntry<T>>()
  for (const entry of entries) {
    const id = `${entry.level}\0${entry.key}`
    const current = best.get(id)
    if (!current || rank(entry.origin) < rank(current.origin)) {
      best.set(id, entry)
    }
  }

  const kept: ShadowEntry<T>[] = []
  const dropped: Dropped<ShadowEntry<T>>[] = []
  for (const entry of entries) {
    const winner = best.get(`${entry.level}\0${entry.key}`)!
    if (entry.origin !== undefined && winner.origin !== entry.origin) {
      dropped.push(drop(entry, 'shadow', winner))
      continue
    }
    kept.push(entry)
  }
  return { kept, dropped }
}
