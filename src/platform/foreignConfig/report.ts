/**
 * What `/init` is told about other agents' config in the project.
 *
 * `/init` proposes skills, rules and hooks; in a repo set up for another agent
 * many of those already exist and already load in place. This lists, per
 * agent, what was found at the project root and what happens to it — read in
 * place, translated, left out by `foreignAgents`, or only reachable through
 * `/import` — plus the copies and links the project keeps for several agents,
 * so the prompt can avoid proposing a duplicate and the recap can name what
 * is left to do.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'fs'
import { basename, join, relative } from 'path'

import { getProjectInstructionFilePath } from 'src/memory/instructions/projectInstructions.js'
import {
  contentHash,
  dedupeForeign,
  dropShadowed,
  type Dropped,
  type DedupeEntry,
} from 'src/platform/foreignConfig/dedupe.js'
import { readForeignProjectHooks } from 'src/platform/foreignConfig/hooks.js'
import {
  foreignInstructionFiles,
  getEnabledForeignAgents,
  isDirectory,
  isProjectDir,
  type Origin,
} from 'src/platform/foreignConfig/inPlace.js'
import { collectOpencodeInstructions } from 'src/platform/foreignConfig/opencodeInstructions.js'
import { collectImportPlan } from 'src/platform/import/collect.js'
import { createCollectContext } from 'src/platform/import/context.js'
import { ADAPTERS } from 'src/platform/import/registry.js'
import type {
  ForeignAgentAdapter,
  ForeignAgentId,
  ForeignSurface,
  ImportArtifact,
} from 'src/platform/import/types.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isENOENT } from 'src/shared/errors.js'

const SURFACES: readonly ForeignSurface[] = ['rules', 'skills', 'commands', 'agents']

const PENDING_WORDS: Partial<Record<ImportArtifact['kind'], string>> = {
  mcpServer: 'MCP server',
  settingsKey: 'setting',
  rule: 'rule',
  command: 'command',
  agent: 'agent',
  skillDir: 'skill',
  skill: 'skill',
  instructions: 'instruction file',
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function countsOf(words: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
  return [...counts].map(([word, n]) => count(n, word)).join(', ')
}

/** What one agent keeps at the project root, one line per thing found. */
function agentLines(
  adapter: ForeignAgentAdapter,
  cwd: string,
  enabled: boolean,
): string[] {
  const off = 'not read: left out of foreignAgents'
  const lines: string[] = []

  for (const surface of SURFACES) {
    for (const dir of adapter.project.verbatim[surface] ?? []) {
      if (isDirectory(join(cwd, dir))) {
        lines.push(`${surface}: ${dir}/ — ${enabled ? 'read in place' : off}`)
      }
    }
  }

  const translated = adapter.project.translated(
    { ctx: createCollectContext({ cwd }), agent: adapter.id, scope: 'project' },
    cwd,
  )
  const byKind = new Map<string, string[]>()
  for (const artifact of translated.artifacts) {
    const names = byKind.get(artifact.kind) ?? []
    names.push(relative(cwd, artifact.source))
    byKind.set(artifact.kind, names)
  }
  for (const [kind, sources] of byKind) {
    const from = [...new Set(sources.map(source => source.split('/').slice(0, 2).join('/')))]
    lines.push(
      `${count(sources.length, kind)} from ${from.join(', ')} — ${enabled ? 'read in place, translated' : off}`,
    )
  }

  const instructionFile = adapter.project.instructionFile?.(cwd)
  if (instructionFile && existsSync(instructionFile)) {
    const loaded = getProjectInstructionFilePath(cwd, existsSync, dir =>
      foreignInstructionFiles(dir),
    )
    const status = !enabled
      ? off
      : loaded === instructionFile
        ? 'loaded'
        : `not loaded: ${relative(cwd, loaded)} takes precedence`
    lines.push(`instructions: ${relative(cwd, instructionFile)} — ${status}`)
  }

  for (const file of readForeignProjectHooks(cwd, [adapter.id])) {
    lines.push(`hooks: ${relative(cwd, file.path)} — ${enabled ? 'run in place' : off}`)
  }

  return lines
}

type Item = { path: string; name: string; origin: Origin; content: string }

/**
 * A file's text, or null when it cannot be read: a dangling link or an
 * unreadable file is skipped here as every loader skips it.
 */
function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8')
  } catch (e: unknown) {
    if (!isENOENT(e)) logForDebugging(`[foreign-config] cannot read ${path}: ${e}`)
    return null
  }
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch (e: unknown) {
    if (!isENOENT(e)) logForDebugging(`[foreign-config] cannot resolve ${path}: ${e}`)
    return null
  }
}

function skillsIn(dir: string, origin: Origin): Item[] {
  if (!isDirectory(dir)) return []
  // Sorted, as the skill loader reads them, so the copy it keeps is named.
  const items: Item[] = []
  for (const name of readdirSync(dir).sort()) {
    const content = readText(join(dir, name, 'SKILL.md'))
    if (content !== null) {
      items.push({ path: join(dir, name), name, origin, content })
    }
  }
  return items
}

function rulesIn(dir: string, origin: Origin): Item[] {
  if (!isDirectory(dir)) return []
  const items: Item[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      if (isDirectory(path)) walk(path)
      else if (entry.endsWith('.md')) {
        const content = readText(path)
        if (content !== null) {
          items.push({ path, name: relative(dir, path), origin, content })
        }
      }
    }
  }
  walk(dir)
  return items
}

function describeDrop(cwd: string, dropped: Dropped<{ path: string }>): string {
  const what = relative(cwd, dropped.entry.path)
  const kept = relative(cwd, dropped.keptPath)
  switch (dropped.reason) {
    case 'link':
      return `${what} links to ${kept}: loaded once, as the original`
    case 'copy':
      return `${what} has the same bytes as ${kept}: loaded once; it could become a link`
    case 'shadow':
      return `${what} and ${kept} share a name but differ: ${kept} wins`
  }
}

/** The links, copies and diverged copies among the skills and rules at `cwd`. */
function duplicateLines(cwd: string, enabled: readonly ForeignAgentId[]): string[] {
  const lines: string[] = []
  for (const [surface, list] of [
    ['skills', skillsIn],
    ['rules', rulesIn],
  ] as const) {
    const items: Item[] = [...list(join(cwd, '.claudin', surface), undefined)]
    for (const adapter of ADAPTERS) {
      if (!enabled.includes(adapter.id)) continue
      for (const dir of adapter.project.verbatim[surface] ?? []) {
        items.push(...list(join(cwd, dir), adapter.id))
      }
    }
    const entries: DedupeEntry<Item>[] = items.map(item => ({
      item,
      origin: item.origin,
      path: item.path,
      identity: realpathOrNull(item.path),
      hash: contentHash(item.content),
    }))
    const deduped = dedupeForeign(entries)
    const shadowed = dropShadowed(
      deduped.kept.map(entry => ({
        item: entry.item,
        origin: entry.origin,
        path: entry.path,
        level: cwd,
        key: entry.item.name,
      })),
    )
    for (const dropped of [...deduped.dropped, ...shadowed.dropped]) {
      lines.push(describeDrop(cwd, dropped))
    }
  }
  return lines
}

/**
 * The markdown block `/init` appends to its prompt, or null when the project
 * has nothing from another agent.
 */
export async function describeForeignProjectConfig(
  cwd: string,
  projectRoot: string = cwd,
): Promise<string | null> {
  // At the home directory, `.claude/` and friends are user config, not project config.
  if (!isProjectDir(cwd)) return null
  const enabled = getEnabledForeignAgents()
  const ctx = createCollectContext({ cwd })
  const sections: string[] = []
  // Every agent with something at the project root, listed or not: one whose
  // only project config is an MCP server still has something to /import.
  const found = ADAPTERS.filter(adapter =>
    adapter
      .probePaths(ctx)
      .some(probe => probe.scope === 'project' && existsSync(probe.path)),
  ).map(adapter => adapter.id)

  for (const adapter of ADAPTERS) {
    const lines = agentLines(adapter, cwd, enabled.includes(adapter.id))
    if (adapter.id === 'opencode') {
      const { files, skipped } = await collectOpencodeInstructions(cwd, projectRoot)
      const on = enabled.includes('opencode')
      for (const file of files) {
        lines.push(`instructions: ${relative(cwd, file)} (listed in opencode's config) — ${on ? 'loaded' : 'not read: left out of foreignAgents'}`)
      }
      for (const skip of skipped) {
        lines.push(`instructions: ${skip.entry} (${basename(skip.config)}) — not read: ${skip.reason}`)
      }
    }
    if (lines.length === 0) continue
    sections.push(`- ${adapter.label}\n${lines.map(line => `  - ${line}`).join('\n')}`)
  }

  const plan = await collectImportPlan(ctx, found, enabled)
  const pending = new Map<ForeignAgentId, string[]>()
  for (const artifact of plan.artifacts) {
    const word = PENDING_WORDS[artifact.kind]
    if (artifact.scope !== 'project' || !word) continue
    pending.set(artifact.agent, [...(pending.get(artifact.agent) ?? []), word])
  }
  if (sections.length === 0 && pending.size === 0) return null

  const duplicates = duplicateLines(cwd, enabled)
  const labelOf = (id: ForeignAgentId): string =>
    ADAPTERS.find(adapter => adapter.id === id)?.label ?? id

  const blocks = [
    '## Other agents\u2019 config in this project',
    `Claudin reads these in place (the \`foreignAgents\` setting; now: ${enabled.length === ADAPTERS.length ? 'every agent' : enabled.length === 0 ? 'none' : enabled.join(', ')}). Do not propose a skill, rule, subagent or hook that one of them already provides.`,
  ]
  if (sections.length > 0) blocks.push(sections.join('\n'))
  if (duplicates.length > 0) {
    blocks.push(
      `Kept for several agents:\n${duplicates.map(line => `- ${line}`).join('\n')}`,
    )
  }
  if (pending.size > 0) {
    blocks.push(
      `Not read in place — \`/import\` can copy them:\n${[...pending]
        .map(([id, words]) => `- ${labelOf(id)}: ${countsOf(words)}`)
        .join('\n')}`,
    )
  }
  return blocks.join('\n\n')
}
