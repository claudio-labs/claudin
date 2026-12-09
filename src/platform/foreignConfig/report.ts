/**
 * What `/init` is told about other agents' config in the project.
 *
 * `/init` proposes skills, rules and hooks; in a repo set up for another agent
 * many of those already exist and already load in place. This lists, per
 * agent, what was found at the project root and what happens to it — read in
 * place, translated, or left out by the `harness` setting — plus the copies
 * and links the project keeps for several agents, so the prompt can avoid
 * proposing a duplicate. It also names the root instruction file that loads,
 * which a chosen harness can make CLAUDE.md or GEMINI.md rather than
 * AGENTS.md, and, while a project with several agents has no harness yet,
 * asks the model to have the user choose one first.
 */
import { existsSync, realpathSync } from 'fs'
import { basename, dirname, join, relative, sep } from 'path'

import {
  getProjectInstructionFilePath,
  PRIMARY_PROJECT_INSTRUCTION_FILE,
} from 'src/memory/instructions/projectInstructions.js'
import {
  contentHash,
  dedupeForeign,
  dropShadowed,
  type Dropped,
  type DedupeEntry,
} from 'src/platform/foreignConfig/dedupe.js'
import {
  type AgentFindings,
  describeHarnessContents,
  findProjectConfig,
  formatHarnessTokens,
  harnessesFrom,
  markdownFilesIn,
  type ProjectHarness,
  readText,
  skillFilesIn,
  unledInstructionFile,
} from 'src/platform/foreignConfig/harnesses.js'
import {
  foreignInstructionFiles,
  getChosenHarness,
  getEnabledForeignAgents,
  getHarness,
  isProjectDir,
  NEUTRAL_ORIGIN,
  type Origin,
  verbatimDirsAt,
} from 'src/platform/foreignConfig/inPlace.js'
import { ADAPTERS, getAdapter } from 'src/platform/import/registry.js'
import type { ForeignAgentId, ForeignSurface } from 'src/platform/import/types.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isENOENT } from 'src/shared/errors.js'
import { plural } from 'src/shared/text/stringUtils.js'

const SURFACES: readonly ForeignSurface[] = ['rules', 'skills', 'commands', 'agents']

function count(n: number, word: string): string {
  return `${n} ${plural(n, word)}`
}

/** Why an agent is not read: only a `harness` choice leaves one out. */
function offReason(): string {
  return `not read: harness is "${getHarness()}"`
}

/** The `harness` setting as the `/init` prompt names it. */
function describeHarness(): string {
  const harness = getHarness()
  if (harness === undefined) return 'not chosen, so every agent'
  if (harness === 'all') return 'every agent'
  if (harness === 'none') return 'none'
  return getAdapter(harness)?.label ?? harness
}

/** The agent directory a translated file came from: `.cursor/rules`, `.gemini/commands`. */
function sourceDir(item: { level: string; source: string }): string {
  return join(item.level, ...relative(item.level, item.source).split(sep).slice(0, 2))
}

/** What one agent keeps in the project, one line per thing found. */
function agentLines(findings: AgentFindings, cwd: string, enabled: boolean): string[] {
  const off = offReason()
  const lines = findings.dirs.map(
    dir => `${dir.surface}: ${relative(cwd, dir.path)}/ — ${enabled ? 'read in place' : off}`,
  )

  const byKind = new Map<string, string[]>()
  for (const item of findings.translated) {
    const sources = byKind.get(item.kind) ?? []
    sources.push(relative(cwd, sourceDir(item)))
    byKind.set(item.kind, sources)
  }
  for (const [kind, sources] of byKind) {
    lines.push(
      `${count(sources.length, kind)} from ${[...new Set(sources)].join(', ')} — ${enabled ? 'read in place, translated' : off}`,
    )
  }

  for (const file of findings.instructionFiles) {
    const loaded = getProjectInstructionFilePath(file.level, existsSync, dir =>
      foreignInstructionFiles(dir),
    )
    const status = !enabled
      ? off
      : loaded === file.path
        ? 'loaded'
        : `not loaded: ${relative(cwd, loaded)} takes precedence`
    lines.push(`instructions: ${relative(cwd, file.path)} — ${status}`)
  }

  for (const file of findings.hooks) {
    lines.push(`hooks: ${relative(cwd, file)} — ${enabled ? 'run in place' : off}`)
  }

  const label = findings.adapter.label
  for (const file of findings.listed.files) {
    lines.push(`instructions: ${relative(cwd, file)} (listed in ${label}'s config) — ${enabled ? 'loaded' : off}`)
  }
  for (const skip of findings.listed.skipped) {
    lines.push(`instructions: ${skip.entry} (${basename(skip.config)}) — not read: ${skip.reason}`)
  }
  return lines
}

type Item = { path: string; name: string; origin: Origin; content: string }

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch (e: unknown) {
    if (!isENOENT(e)) logForDebugging(`[foreign-config] cannot resolve ${path}: ${e}`)
    return null
  }
}

// Sorted, as the loaders read them, so the copy they keep is the one named.
function skillsIn(dir: string, origin: Origin): Item[] {
  return skillFilesIn(dir).flatMap(file => {
    const content = readText(file)
    const path = dirname(file)
    return content === null ? [] : [{ path, name: basename(path), origin, content }]
  })
}

function rulesIn(dir: string, origin: Origin): Item[] {
  return markdownFilesIn(dir).flatMap(path => {
    const content = readText(path)
    return content === null ? [] : [{ path, name: relative(dir, path), origin, content }]
  })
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
    for (const dir of verbatimDirsAt(cwd, surface, enabled)) {
      items.push(...list(dir.path, dir.origin))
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

/** The vendor-neutral directories here, read whatever the harness. */
function neutralLines(cwd: string): string[] {
  return SURFACES.flatMap(surface =>
    verbatimDirsAt(cwd, surface, [])
      .filter(dir => dir.origin === NEUTRAL_ORIGIN)
      .map(dir => `${surface}: ${relative(cwd, dir.path)}/ — read in place, whatever the harness`),
  )
}

/**
 * The root instruction file that loads here when it is not AGENTS.md, so
 * Phase 4 edits the file that loads rather than writing one that does not.
 */
function instructionFileLine(cwd: string): string | null {
  const file = getProjectInstructionFilePath(cwd, existsSync, dir => foreignInstructionFiles(dir))
  if (!existsSync(file) || file === join(cwd, PRIMARY_PROJECT_INSTRUCTION_FILE)) return null
  const loads = `The root instruction file Claudin loads here is \`${relative(cwd, file)}\`: Phase 4 updates it in place`
  const chosen = getChosenHarness()
  // Only a chosen harness's file outranks AGENTS.md; otherwise AGENTS.md is
  // missing, and writing it would take this file's place.
  return chosen && foreignInstructionFiles(cwd).leading.includes(file)
    ? `${loads} instead of writing AGENTS.md, which would not load while the harness is ${getAdapter(chosen)?.label ?? chosen}.`
    : `${loads} rather than writing AGENTS.md, which would load instead of it.`
}

/** The root instruction file that loads with nothing leading, for `all` and `none`. */
function unledInstructionLine(cwd: string, enabled: readonly ForeignAgentId[]): string {
  const file = unledInstructionFile(cwd, enabled)
  return file ? relative(cwd, file) : 'none yet: AGENTS.md is the one to create'
}

/**
 * Before Phase 1, while a project with several agents has no harness: what to
 * ask, what to write, and which instruction file each answer leaves to edit.
 * The agents come heaviest first, since AskUserQuestion shows four options
 * and the ones that do not fit go to "Other".
 */
function harnessQuestion(cwd: string, harnesses: readonly ProjectHarness[]): string {
  const options = [...harnesses].sort((a, b) => b.tokens - a.tokens).map(
    harness =>
      `- ${harness.label} (\`"${harness.id}"\`): ${harness.instructionFile ? relative(cwd, harness.instructionFile) : 'no instruction file yet: AGENTS.md is the one to create'} · ${describeHarnessContents({ ...harness, instructionFile: null }, cwd) || 'nothing else'} · ${formatHarnessTokens(harness.tokens)}`,
  )
  options.push(
    `- All (\`"all"\`): ${unledInstructionLine(cwd, ADAPTERS.map(adapter => adapter.id))}, and every agent above`,
    `- None (\`"none"\`): ${unledInstructionLine(cwd, [])}, and only Claudin's own config`,
  )
  return [
    '### Before Phase 1: choose the harness',
    'This project has config for several agents, and Claudin reads all of them until one is chosen. First ask, with AskUserQuestion, whose config Claudin should read, from the lines below. It takes four options: with more lines than that, offer the first three agents and All, and name every other line in the question so it can be typed in "Other" (by its label or its value). Write the answer right away, before the Phase 1 questions, into `.claudin/settings.local.json` as `"harness": "<value>"`, the quoted value of the line chosen, never its label (merge it into the file when it exists). The file is personal: when `git check-ignore -q .claudin/settings.local.json` says it is not ignored, append `**/.claudin/settings.local.json` to `~/.config/git/ignore`, as Claudin does when it writes the file itself. Use the instruction file named for that answer in Phase 4:',
    options.join('\n'),
  ].join('\n')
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
  const findings = await findProjectConfig(cwd, projectRoot)
  const sections: string[] = []

  for (const agent of findings) {
    const lines = agentLines(agent, cwd, enabled.includes(agent.adapter.id))
    if (lines.length === 0) continue
    sections.push(`- ${agent.adapter.label}\n${lines.map(line => `  - ${line}`).join('\n')}`)
  }
  const neutral = neutralLines(cwd)
  if (neutral.length > 0) {
    sections.push(`- Vendor-neutral\n${neutral.map(line => `  - ${line}`).join('\n')}`)
  }
  if (sections.length === 0) return null

  const duplicates = duplicateLines(cwd, enabled)

  const blocks = [
    '## Other agents\u2019 config in this project',
    `Claudin reads these in place (the \`harness\` setting; now: ${describeHarness()}). Do not propose a skill, rule, subagent or hook that one of them already provides.`,
  ]
  const harnesses = getHarness() === undefined ? harnessesFrom(findings, cwd) : []
  if (harnesses.length >= 2) blocks.push(harnessQuestion(cwd, harnesses))
  else {
    const line = instructionFileLine(cwd)
    if (line) blocks.push(line)
  }
  if (sections.length > 0) blocks.push(sections.join('\n'))
  if (duplicates.length > 0) {
    blocks.push(
      `Kept for several agents:\n${duplicates.map(line => `- ${line}`).join('\n')}`,
    )
  }
  return blocks.join('\n\n')
}
