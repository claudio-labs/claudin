/**
 * One copy of each thing, when a project carries the same config for several
 * agents.
 *
 * Repos that serve more than one agent link or copy the same skill and rule
 * into each agent's directory. Three cases, and the rules for them:
 *
 * - **Link** (two paths, one realpath): the entry that IS the file wins, so a
 *   `.claudin/skills/x -> ../../.claude/skills/x` loads as Claude Code's skill
 *   and gets its variables translated. Between two entries of the same origin
 *   the first wins, which is what the loaders did before foreign dirs existed.
 * - **Copy** (same bytes, any name): a foreign entry identical to one already
 *   kept is dropped. Claudin's own entries are never compared with each other.
 * - **Shadow** (same name at the same level): Claudin's own wins, then the
 *   agent listed first in the registry.
 */
import { createHash } from 'crypto'

import type { Origin } from 'src/platform/foreignConfig/inPlace.js'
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

export type DroppedReason = 'link' | 'copy' | 'shadow'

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
  return origin === undefined ? -1 : FOREIGN_AGENT_IDS.indexOf(origin)
}

function drop<E extends { path: string }>(
  entry: E,
  reason: DroppedReason,
  kept: { path: string },
): Dropped<E> {
  logForDebugging(`[foreign-config] ${reason}: ${entry.path} (kept ${kept.path})`)
  return { entry, reason, keptPath: kept.path }
}

/** Per realpath, the entry that loads: the original, else the first. */
function linkWinners<T>(
  entries: readonly DedupeEntry<T>[],
): Map<string, DedupeEntry<T>> {
  const winners = new Map<string, DedupeEntry<T>>()
  for (const entry of entries) {
    if (entry.identity === null) continue
    const current = winners.get(entry.identity)
    if (!current) {
      winners.set(entry.identity, entry)
      continue
    }
    if (current.origin === entry.origin) continue
    if (entry.path === entry.identity && current.path !== current.identity) {
      winners.set(entry.identity, entry)
    }
  }
  return winners
}

/**
 * Collapses links and copies. A link group's winner takes the place of the
 * group's first entry, so the loaders' "first one wins" order is unchanged for
 * everything that was not a duplicate.
 */
export function dedupeForeign<T>(
  entries: readonly DedupeEntry<T>[],
): DedupeResult<DedupeEntry<T>> {
  const winners = linkWinners(entries)
  const dropped: Dropped<DedupeEntry<T>>[] = []
  const chosen: DedupeEntry<T>[] = []
  const emitted = new Set<string>()

  for (const entry of entries) {
    if (entry.identity === null) {
      chosen.push(entry)
      continue
    }
    const winner = winners.get(entry.identity)!
    if (winner !== entry) dropped.push(drop(entry, 'link', winner))
    if (emitted.has(entry.identity)) continue
    emitted.add(entry.identity)
    chosen.push(winner)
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
