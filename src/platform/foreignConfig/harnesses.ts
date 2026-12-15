/**
 * What each other agent keeps in the project, as the in-place readers would
 * load it with that agent as the harness.
 *
 * A repo set up for several agents loads all of them while the `harness`
 * setting is unset. This is what the startup picker, `/harness` and `/init`
 * show so that one can be chosen on what it costs: counts per surface and a
 * rough figure for what it keeps in context every turn. It is built on the
 * same lookups the loaders use (`verbatimDirsAt`, `translatedAt`, the hooks
 * and listed-instructions readers), at the same project levels and with that
 * one agent enabled, so it cannot drift from what loads; `/init`'s report
 * lists from it too.
 */
import { existsSync, readdirSync, readFileSync } from 'fs'
import { basename, dirname, join, relative } from 'path'

import { getProjectLevelsUpToHome } from 'src/memory/instructions/markdownConfigLoader.js'
import {
  getProjectInstructionFilePath,
  isOwnProjectInstructionFile,
} from 'src/memory/instructions/projectInstructions.js'
import { readForeignProjectHooks } from 'src/platform/foreignConfig/hooks.js'
import {
  getHarness,
  isDirectory,
  isProjectDir,
  listedInstructions,
  type TranslatedAt,
  translatedAt,
  verbatimDirsAt,
} from 'src/platform/foreignConfig/inPlace.js'
import { ADAPTERS } from 'src/platform/import/registry.js'
import type {
  ForeignAgentAdapter,
  ForeignAgentId,
  ForeignSurface,
  Harness,
  ListedInstructions,
} from 'src/platform/import/types.js'
import { updateSettingsForSource } from 'src/platform/settings/settings.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isENOENT } from 'src/shared/errors.js'
import { parseFrontmatter } from 'src/shared/frontmatterParser.js'
import { formatTokens } from 'src/shared/text/format.js'
import { plural } from 'src/shared/text/stringUtils.js'
import { roughTokenCountEstimation } from 'src/agent/context/tokenEstimation.js'

type HarnessCounts = {
  rules: number
  skills: number
  commands: number
  agents: number
  hooks: number
  /** Instruction files the agent's own config lists (opencode's `instructions`). */
  instructions: number
}

export type ProjectHarness = {
  id: ForeignAgentAdapter['id']
  label: string
  /**
   * The root instruction file that loads with this harness chosen, at the
   * outermost project level that has one; null when none exists.
   */
  instructionFile: string | null
  counts: HarnessCounts
  /**
   * Roughly what it keeps in context every turn: the instruction files, its
   * rules without `paths:`, the listing of its skills, commands and agents,
   * and the instruction files its config lists.
   */
  tokens: number
  /** The instruction files' share of `tokens`. */
  instructionTokens: number
}

type TranslatedItem = TranslatedAt['items'][number]

/** What one agent keeps in the project, found where the loaders look for it. */
export type AgentFindings = {
  adapter: ForeignAgentAdapter
  /** Its directories read verbatim, at every project level. */
  dirs: Array<{ surface: ForeignSurface; path: string }>
  /** Its files read through a translator, with the level each was found at. */
  translated: Array<TranslatedItem & { level: string }>
  /** Its own root instruction files that exist; AGENTS.md and CLAUDE.md are not its own. */
  instructionFiles: Array<{ level: string; path: string }>
  /** Its hook files, which load from the session directory only. */
  hooks: string[]
  /** The instruction files its config lists, and the entries left unread. */
  listed: ListedInstructions
}

const SURFACES: readonly ForeignSurface[] = ['rules', 'skills', 'commands', 'agents']

/**
 * A file's text, or null when it cannot be read: a dangling link or an
 * unreadable file is skipped here as every loader skips it.
 */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8')
  } catch (e: unknown) {
    if (!isENOENT(e)) logForDebugging(`[foreign-config] cannot read ${path}: ${e}`)
    return null
  }
}

/**
 * A directory's entries, sorted as the loaders read them. An unreadable one
 * has none: one folder must not fail the startup question.
 */
function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir).sort()
  } catch (e: unknown) {
    if (!isENOENT(e)) logForDebugging(`[foreign-config] cannot list ${dir}: ${e}`)
    return []
  }
}

/** Every `.md` under `dir`, depth first. */
export function markdownFilesIn(dir: string): string[] {
  const files: string[] = []
  const walk = (current: string): void => {
    for (const entry of entriesOf(current)) {
      const path = join(current, entry)
      if (isDirectory(path)) walk(path)
      else if (entry.endsWith('.md')) files.push(path)
    }
  }
  walk(dir)
  return files
}

/** The `SKILL.md` of each skill folder in `dir`. */
export function skillFilesIn(dir: string): string[] {
  return entriesOf(dir)
    .map(name => join(dir, name, 'SKILL.md'))
    .filter(path => existsSync(path))
}

/** The directories the loaders walk from `cwd`: up to the git root, never home. */
function projectLevels(cwd: string): string[] {
  return getProjectLevelsUpToHome(cwd).filter(isProjectDir)
}

async function findingsOf(
  adapter: ForeignAgentAdapter,
  levels: readonly string[],
  cwd: string,
  projectRoot: string,
): Promise<AgentFindings> {
  const only = [adapter.id]
  const lists = await listedInstructions(cwd, projectRoot, only)
  return {
    adapter,
    dirs: levels.flatMap(level =>
      SURFACES.flatMap(surface =>
        verbatimDirsAt(level, surface, only)
          .filter(dir => dir.origin === adapter.id)
          .map(dir => ({ surface, path: dir.path })),
      ),
    ),
    translated: levels.flatMap(level =>
      translatedAt(level, only).items.map(item => ({ ...item, level })),
    ),
    instructionFiles: levels.flatMap(level =>
      (adapter.project.instructionFiles?.(level) ?? [])
        .filter(path => !isOwnProjectInstructionFile(level, path) && existsSync(path))
        .map(path => ({ level, path })),
    ),
    hooks: readForeignProjectHooks(cwd, only).map(file => file.path),
    listed: {
      files: lists.flatMap(list => list.files),
      skipped: lists.flatMap(list => list.skipped),
    },
  }
}

/** Every agent's findings from `cwd`, in registry order, whether it has any or not. */
export async function findProjectConfig(
  cwd: string,
  projectRoot: string = cwd,
): Promise<AgentFindings[]> {
  if (!isProjectDir(cwd)) return []
  const levels = projectLevels(cwd)
  return Promise.all(ADAPTERS.map(adapter => findingsOf(adapter, levels, cwd, projectRoot)))
}

class Tally {
  readonly counts: HarnessCounts = {
    rules: 0,
    skills: 0,
    commands: 0,
    agents: 0,
    hooks: 0,
    instructions: 0,
  }
  tokens = 0

  constructor(private readonly bytesPerToken?: number) {}

  estimate(text: string): number {
    return roughTokenCountEstimation(text, this.bytesPerToken)
  }

  /** A rule loads whole unless its `paths:` scope it to some files. */
  rule(markdown: string): void {
    this.counts.rules++
    const { frontmatter, content } = parseFrontmatter(markdown)
    if (!frontmatter.paths) this.tokens += this.estimate(content)
  }

  /** A skill, command or agent costs its line in the listing. */
  listed(kind: 'skills' | 'commands' | 'agents', name: string, markdown: string): void {
    this.counts[kind]++
    const { description } = parseFrontmatter(markdown).frontmatter
    this.tokens += this.estimate(`${name}: ${typeof description === 'string' ? description : ''}`)
  }
}

const SURFACE_OF = { skill: 'skills', command: 'commands', agent: 'agents' } as const

function tally(findings: AgentFindings, bytesPerToken?: number): Tally {
  const counted = new Tally(bytesPerToken)
  for (const dir of findings.dirs) {
    if (dir.surface === 'rules') {
      for (const path of markdownFilesIn(dir.path)) {
        const text = readText(path)
        if (text !== null) counted.rule(text)
      }
      continue
    }
    const skills = dir.surface === 'skills'
    for (const path of skills ? skillFilesIn(dir.path) : markdownFilesIn(dir.path)) {
      const text = readText(path)
      const name = skills ? basename(dirname(path)) : basename(path, '.md')
      if (text !== null) counted.listed(dir.surface, name, text)
    }
  }
  for (const item of findings.translated) {
    if (item.kind === 'rule') counted.rule(item.markdown)
    else counted.listed(SURFACE_OF[item.kind], item.name, item.markdown)
  }
  counted.counts.hooks = findings.hooks.length
  for (const file of findings.listed.files) {
    counted.counts.instructions++
    counted.tokens += counted.estimate(readText(file) ?? '')
  }
  return counted
}

/** The root instruction file that loads at `level` were `adapter` the harness. */
function instructionFileFor(adapter: ForeignAgentAdapter, level: string): string | null {
  const file = getProjectInstructionFilePath(level, existsSync, dir => ({
    leading: adapter.project.instructionFiles?.(dir) ?? [],
    trailing: [],
  }))
  return existsSync(file) ? file : null
}

/**
 * The root instruction file that loads at `dir` with `enabled` read and none
 * of them leading: AGENTS.md, then CLAUDE.md, then theirs in registry order.
 */
export function unledInstructionFile(
  dir: string,
  enabled: readonly ForeignAgentId[],
): string | null {
  const file = getProjectInstructionFilePath(dir, existsSync, at => ({
    leading: [],
    trailing: ADAPTERS.filter(adapter => enabled.includes(adapter.id)).flatMap(
      adapter => adapter.project.instructionFiles?.(at) ?? [],
    ),
  }))
  return existsSync(file) ? file : null
}

/**
 * The agents with project config among `findings`, in registry order.
 * AGENTS.md and CLAUDE.md alone make no agent: they are Claudin's own names too.
 */
export function harnessesFrom(
  findings: readonly AgentFindings[],
  cwd: string,
  bytesPerToken?: number,
): ProjectHarness[] {
  const levels = projectLevels(cwd)
  const found: ProjectHarness[] = []
  for (const agent of findings) {
    const counted = tally(agent, bytesPerToken)
    const somethingHere =
      Object.values(counted.counts).some(n => n > 0) || agent.instructionFiles.length > 0
    if (!somethingHere) continue

    // Most specific level first, so the last one found is the project's own.
    const files = levels.flatMap(level => instructionFileFor(agent.adapter, level) ?? [])
    const instructionTokens = files.reduce(
      (sum, file) => sum + counted.estimate(readText(file) ?? ''),
      0,
    )
    found.push({
      id: agent.adapter.id,
      label: agent.adapter.label,
      instructionFile: files.at(-1) ?? null,
      counts: counted.counts,
      tokens: counted.tokens + instructionTokens,
      instructionTokens,
    })
  }
  return found
}

/** Every agent with project config from `cwd` up to the git root, in registry order. */
export async function detectProjectHarnesses(
  cwd: string,
  projectRoot: string = cwd,
  bytesPerToken?: number,
): Promise<ProjectHarness[]> {
  return harnessesFrom(await findProjectConfig(cwd, projectRoot), cwd, bytesPerToken)
}

/**
 * Roughly what `all` keeps in context: every harness's share, and the
 * instruction files that load when none leads.
 */
export function estimateAllTokens(
  cwd: string,
  harnesses: readonly ProjectHarness[],
  bytesPerToken?: number,
): number {
  const ids = harnesses.map(harness => harness.id)
  const instructions = projectLevels(cwd).reduce((sum, level) => {
    const file = unledInstructionFile(level, ids)
    return file ? sum + roughTokenCountEstimation(readText(file) ?? '', bytesPerToken) : sum
  }, 0)
  return (
    harnesses.reduce((sum, harness) => sum + harness.tokens - harness.instructionTokens, 0) +
    instructions
  )
}

const COUNT_WORDS: ReadonlyArray<[keyof HarnessCounts, string]> = [
  ['rules', 'rule'],
  ['skills', 'skill'],
  ['commands', 'command'],
  ['agents', 'agent'],
  ['hooks', 'hook file'],
  ['instructions', 'listed instruction file'],
]

/** "CLAUDE.md · 6 rules · 4 skills · 3 agents", relative to `cwd`. */
export function describeHarnessContents(harness: ProjectHarness, cwd: string): string {
  const parts: string[] = []
  if (harness.instructionFile) parts.push(relative(cwd, harness.instructionFile))
  for (const [key, word] of COUNT_WORDS) {
    const n = harness.counts[key]
    if (n > 0) parts.push(`${n} ${plural(n, word)}`)
  }
  return parts.join(' · ')
}

/** "~5.8k tokens". */
export function formatHarnessTokens(tokens: number): string {
  return `~${formatTokens(tokens)} tokens`
}

/**
 * The harnesses to offer when the project still needs a choice — nothing set
 * one and more than one agent has config here — or null.
 */
export async function harnessesToOffer(
  cwd: string,
  projectRoot: string = cwd,
): Promise<ProjectHarness[] | null> {
  if (getHarness() !== undefined || !isProjectDir(cwd)) return null
  const found = await detectProjectHarnesses(cwd, projectRoot)
  return found.length >= 2 ? found : null
}

/**
 * Records the choice in `.claudin/settings.local.json`: personal and
 * gitignored, so each person on a shared repo picks their own harness.
 */
export function saveHarness(harness: Harness): Error | null {
  return updateSettingsForSource('localSettings', { harness }).error
}
