/**
 * Reads other agents' project config where it already is.
 *
 * `/import` copies a foreign agent's files into `.claudin/` once; this reads
 * them on every load instead, so the other agent's file stays the source. Both
 * sit on the same adapters (`src/platform/import/registry.ts`): an adapter
 * names the directories that are already in our format (`project.verbatim`,
 * read by the loaders exactly as `.claudin/<surface>` is) and translates the
 * rest (`project.translated`, the same translators `/import` writes with).
 */
import { statSync } from 'fs'
import memoize from 'lodash-es/memoize.js'
import { homedir } from 'os'
import { isAbsolute, join, relative } from 'path'

import type { ForeignInstructionFiles } from 'src/memory/instructions/projectInstructions.js'
import { createCollectContext } from 'src/platform/import/context.js'
import { ADAPTERS } from 'src/platform/import/registry.js'
import type {
  ForeignAgentId,
  ForeignSurface,
  Harness,
  ImportArtifact,
  ListedInstructions,
} from 'src/platform/import/types.js'
// Import as module object so spyOn works in tests (direct imports bypass spies)
import * as settingsModule from 'src/platform/settings/settings.js'

/**
 * The origin of what the vendor-neutral directories hold: no one agent owns
 * `.agents/skills`, the Agent Skills standard, any more than AGENTS.md.
 */
export const NEUTRAL_ORIGIN = 'agents'

/** Whose config an item came from. `undefined` is Claudin's own. */
export type Origin = ForeignAgentId | typeof NEUTRAL_ORIGIN | undefined

export type ForeignDir = { path: string; origin: Exclude<Origin, undefined> }

/**
 * Directories in our format that every agent may read. They load whatever the
 * `harness` setting says, `none` included, and before any one agent's.
 */
const NEUTRAL_VERBATIM: Partial<Record<ForeignSurface, readonly string[]>> = {
  skills: [join('.agents', 'skills')],
}

type TranslatedKind = 'rule' | 'command' | 'agent' | 'skill'

type TranslatedItem = Extract<ImportArtifact, { kind: TranslatedKind }> & {
  agent: ForeignAgentId
}

export type TranslatedAt = {
  items: TranslatedItem[]
  /** What a translator refused or changed, as `/import` would report it. */
  warnings: string[]
}

/** The `harness` setting, or undefined while nothing has chosen one. */
export function getHarness(): Harness | undefined {
  return settingsModule.getInitialSettings().harness
}

/** The one agent the `harness` setting picks; undefined for `all`, `none` and no choice. */
export function getChosenHarness(): ForeignAgentId | undefined {
  const harness = getHarness()
  return harness === undefined || harness === 'all' || harness === 'none'
    ? undefined
    : harness
}

/** The agents read in place, in registry order. No choice, or `all`, means all of them. */
export function getEnabledForeignAgents(): ForeignAgentId[] {
  const harness = getHarness()
  const ids = ADAPTERS.map(adapter => adapter.id)
  // `none` is no agent's id, so the filter leaves nothing.
  return harness === undefined || harness === 'all'
    ? ids
    : ids.filter(id => id === harness)
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Whether `dir` can hold another agent's PROJECT config. The home directory
 * and everything above it cannot: `~/.claude/` there is Claude Code's user
 * config, which stays with `/import` and the startup migration.
 */
export function isProjectDir(dir: string): boolean {
  const toHome = relative(dir, homedir())
  return toHome.startsWith('..') || isAbsolute(toHome)
}

/**
 * The existing verbatim directories for `surface` under `dir`: the
 * vendor-neutral ones, then the enabled agents' in registry order.
 */
export function verbatimDirsAt(
  dir: string,
  surface: ForeignSurface,
  enabled: readonly ForeignAgentId[] = getEnabledForeignAgents(),
): ForeignDir[] {
  const found: ForeignDir[] = []
  if (!isProjectDir(dir)) return found
  for (const relative of NEUTRAL_VERBATIM[surface] ?? []) {
    const path = join(dir, relative)
    if (isDirectory(path)) found.push({ path, origin: NEUTRAL_ORIGIN })
  }
  for (const adapter of ADAPTERS) {
    if (!enabled.includes(adapter.id)) continue
    for (const relative of adapter.project.verbatim[surface] ?? []) {
      const path = join(dir, relative)
      if (isDirectory(path)) found.push({ path, origin: adapter.id })
    }
  }
  return found
}

const TRANSLATED_KINDS: ReadonlySet<string> = new Set<TranslatedKind>([
  'rule',
  'command',
  'agent',
  'skill',
])

function collectTranslatedAt(
  dir: string,
  enabled: readonly ForeignAgentId[],
): TranslatedAt {
  const ctx = createCollectContext({ cwd: dir })
  const result: TranslatedAt = { items: [], warnings: [] }
  for (const adapter of ADAPTERS) {
    if (!enabled.includes(adapter.id)) continue
    const plan = adapter.project.translated(
      { ctx, agent: adapter.id, scope: 'project' },
      dir,
    )
    for (const artifact of plan.artifacts) {
      if (TRANSLATED_KINDS.has(artifact.kind)) {
        result.items.push(artifact as TranslatedItem)
      }
    }
    result.warnings.push(...plan.warnings)
  }
  return result
}

const translatedAtCached = memoize(
  collectTranslatedAt,
  (dir: string, enabled: readonly ForeignAgentId[]) => `${dir}\0${enabled.join(',')}`,
)

/**
 * Everything the enabled agents keep under `dir` in a format of their own,
 * translated. Memoized per directory until `clearForeignConfigCaches`, which
 * runs wherever the skill and memory-file caches are cleared.
 */
export function translatedAt(
  dir: string,
  enabled: readonly ForeignAgentId[] = getEnabledForeignAgents(),
): TranslatedAt {
  if (enabled.length === 0 || !isProjectDir(dir)) return { items: [], warnings: [] }
  return translatedAtCached(dir, enabled)
}

export function clearForeignConfigCaches(): void {
  translatedAtCached.cache.clear?.()
}

/**
 * The existing directories under `dir` that hold another agent's skills or
 * commands, read in place or translated, for the skill watcher.
 */
export function foreignSkillSourceDirsAt(
  dir: string,
  enabled: readonly ForeignAgentId[] = getEnabledForeignAgents(),
): string[] {
  if (!isProjectDir(dir)) return []
  const translatedSources = ADAPTERS.filter(adapter =>
    enabled.includes(adapter.id),
  )
    .flatMap(adapter => adapter.project.watch ?? [])
    .map(relative => join(dir, relative))
    .filter(isDirectory)
  return [
    ...verbatimDirsAt(dir, 'skills', enabled).map(found => found.path),
    ...verbatimDirsAt(dir, 'commands', enabled).map(found => found.path),
    ...translatedSources,
  ]
}

/**
 * The enabled agents' own root instruction files in `dir`. The chosen
 * harness's lead, so its CLAUDE.md or GEMINI.md wins over AGENTS.md; every
 * other agent's trail ours, in registry order.
 */
export function foreignInstructionFiles(
  dir: string,
  enabled: readonly ForeignAgentId[] = getEnabledForeignAgents(),
): ForeignInstructionFiles {
  const leading: string[] = []
  const trailing: string[] = []
  if (!isProjectDir(dir)) return { leading, trailing }
  const chosen = getChosenHarness()
  for (const adapter of ADAPTERS) {
    if (!enabled.includes(adapter.id)) continue
    const files = adapter.project.instructionFiles?.(dir) ?? []
    ;(adapter.id === chosen ? leading : trailing).push(...files)
  }
  return { leading, trailing }
}

/**
 * The instruction files the enabled agents' own config lists for `cwd`
 * (opencode's `instructions`), per agent, in registry order.
 */
export async function listedInstructions(
  cwd: string,
  projectRoot: string,
  enabled: readonly ForeignAgentId[] = getEnabledForeignAgents(),
): Promise<Array<ListedInstructions & { agent: ForeignAgentId }>> {
  if (!isProjectDir(cwd)) return []
  const lists: Array<ListedInstructions & { agent: ForeignAgentId }> = []
  for (const adapter of ADAPTERS) {
    const list = adapter.project.listedInstructions
    if (!enabled.includes(adapter.id) || !list) continue
    lists.push({ agent: adapter.id, ...(await list(cwd, projectRoot)) })
  }
  return lists
}

/** Whether files from this origin were written against Claude Code's names. */
export function speaksClaudeVars(origin: Origin): boolean {
  return ADAPTERS.some(
    adapter => adapter.id === origin && adapter.project.claudeCode !== undefined,
  )
}
