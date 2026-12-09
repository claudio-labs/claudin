/**
 * The vocabulary `/import` speaks.
 *
 * Eight foreign CLIs store the same handful of things in eight different
 * shapes. An adapter's whole job is to turn its agent's files into this closed
 * set of artifacts; `apply.ts` then has exactly one writer per `kind`, and
 * nothing downstream of `collect()` knows which agent an artifact came from
 * except to name it in the report.
 */
import type { McpServerConfig } from 'src/mcp/types.js'
import type { ProviderProfileInput } from 'src/providers/presets/providerProfiles.js'

/** Every agent `/import` knows, in the order `registry.ts` lists them. */
export const FOREIGN_AGENT_IDS = [
  'claude',
  'openclaude',
  'codex',
  'gemini',
  'qwen',
  'opencode',
  'kimi',
  'cursor',
] as const

export type ForeignAgentId = (typeof FOREIGN_AGENT_IDS)[number]

/**
 * What the `harness` setting accepts: the one agent whose project config is
 * read in place, every agent, or none.
 */
export const HARNESS_CHOICES = [...FOREIGN_AGENT_IDS, 'all', 'none'] as const

export type Harness = (typeof HARNESS_CHOICES)[number]

/**
 * Where an artifact came from and where it lands. `user` is `~/.claudin`,
 * `project` is `<cwd>/.claudin` — an agent that keeps the same surface in both
 * places produces one artifact per scope, not one merged artifact.
 */
export type ImportScope = 'user' | 'project'

export type ArtifactStatus = 'new' | 'conflict' | 'identical'

export type ImportArtifactBody =
  | { kind: 'mcpServer'; name: string; config: McpServerConfig }
  | { kind: 'instructions'; text: string }
  | { kind: 'command'; name: string; markdown: string }
  | { kind: 'agent'; name: string; markdown: string }
  | { kind: 'rule'; name: string; markdown: string }
  | { kind: 'skillDir'; name: string; sourceDir: string }
  /** A skill written from a translation, rather than a directory copied. */
  | { kind: 'skill'; name: string; markdown: string }
  | { kind: 'settingsKey'; key: string; value: unknown }
  | {
      kind: 'providerHint'
      /** Display name for the profile this would create. */
      name: string
      provider: NonNullable<ProviderProfileInput['provider']>
      baseUrl: string
      model: string
      /**
       * The NAME of the environment variable the foreign config points at —
       * never its value. `/import` does not move secrets.
       */
      envKey?: string
    }

export type ImportArtifactKind = ImportArtifactBody['kind']

export type ImportArtifact = ImportArtifactBody & {
  agent: ForeignAgentId
  scope: ImportScope
  /** Absolute path this was read from. Shown in the tree and in the report. */
  source: string
  /** Absolute path it would be written to. */
  destination: string
  status: ArtifactStatus
  /** Why `status` is 'conflict' or 'identical', in one user-facing clause. */
  statusReason?: string
}

/**
 * Something the adapter found and deliberately did not turn into an artifact —
 * a credential file, an approval policy, a permission list in a syntax we will
 * not guess at. Naming these is the difference between an importer that is
 * honest about its coverage and one that quietly drops half a config.
 */
export type NotImportable = {
  agent: ForeignAgentId
  label: string
  detail: string
}

export type ImportPlan = {
  artifacts: ImportArtifact[]
  notImportable: NotImportable[]
  warnings: string[]
}

export type ImportReport = {
  applied: ImportArtifact[]
  /** Conflicts left alone because the destination already had a value. */
  skipped: ImportArtifact[]
  notImportable: NotImportable[]
  warnings: string[]
  errors: string[]
}

export type CollectContext = {
  /** `$HOME`. Injected so tests never read the developer's real home. */
  homeDir: string
  /** The project directory being imported into. */
  cwd: string
  /** Where user-scoped artifacts land — `~/.claudin` in production. */
  claudinHomeDir: string
  /**
   * The environment, injected for the same reason as `homeDir`: two agents
   * relocate their config dir with a variable (`CODEX_HOME`, `KIMI_CODE_HOME`),
   * and reading `process.env` directly would let the developer's own shell leak
   * into a test.
   */
  env: Record<string, string | undefined>
}

export type ProbePath = {
  path: string
}

/** Who a collector reads for, and where what it reads would be written. */
export type CollectorTarget = {
  ctx: CollectContext
  agent: ForeignAgentId
  scope: ImportScope
}

/** The surfaces a project holds that Claudin also loads from `.claudin/`. */
export type ForeignSurface = 'rules' | 'skills' | 'commands' | 'agents'

/** Instruction files an agent's own config lists, as read in place. */
export type ListedInstructions = {
  /** The files inside the project, in the order they load. */
  files: string[]
  /** The entries not read, with why — reported, never read or fetched. */
  skipped: Array<{
    entry: string
    /** The config file that listed it. */
    config: string
    reason: 'a URL' | 'outside the project'
  }>
}

/**
 * What an agent keeps inside one project directory. `/import` reads it at the
 * project root; reading in place reads it at every directory of the project
 * walk, which is why everything here takes the directory instead of `ctx.cwd`.
 */
type ProjectSurfaces = {
  /**
   * Directories, relative to the project directory, already in Claudin's own
   * format. They are read exactly as `.claudin/<surface>` is, so nesting,
   * symlinks and `paths:` frontmatter behave the same.
   */
  verbatim: Partial<Record<ForeignSurface, readonly string[]>>
  /** The surfaces that need a translator, translated. Empty when none do. */
  translated: (target: CollectorTarget, dir: string) => ImportPlan
  /**
   * Directories, relative to the project directory, whose changes change what
   * `translated` returns for commands and agents, so they can be watched.
   */
  watch?: readonly string[]
  /**
   * The root instruction files the agent itself reads in `dir`, in its own
   * order, whether or not they exist. The ones that are also ours (AGENTS.md,
   * CLAUDE.md) are listed too: as the chosen harness, they lead in its order.
   */
  instructionFiles?: (dir: string) => readonly string[]
  /**
   * Instruction files the agent's config lists for `cwd`, read after the walk
   * (opencode's `instructions`).
   */
  listedInstructions?: (cwd: string, projectRoot: string) => Promise<ListedInstructions>
  /**
   * Set when the agent writes Claude Code's own formats: its skills and hooks
   * name Claude Code's variables (`foreignConfig/claudeVars.ts`), and the
   * `hooks` of `<settingsDir>/settings*.json` run in place.
   */
  claudeCode?: { settingsDir: string }
}

/**
 * An adapter is a table entry, not a class. Adding a ninth agent means adding
 * one of these and one line in `registry.ts`; nothing else in the slice needs
 * to learn the agent exists.
 */
export type ForeignAgentAdapter = {
  id: ForeignAgentId
  /** How the agent is named to the user, e.g. 'OpenAI Codex'. */
  label: string
  /**
   * Paths whose mere existence means "this agent is configured here". Kept
   * separate from `collect` so detection stays a handful of `existsSync` calls
   * and never parses anything.
   */
  probePaths: (ctx: CollectContext) => ProbePath[]
  collect: (ctx: CollectContext) => Promise<ImportPlan>
  project: ProjectSurfaces
}

export type DetectedAgent = {
  id: ForeignAgentId
  label: string
  /** The probe paths that actually exist, in registry order. */
  roots: ProbePath[]
}

export function emptyPlan(): ImportPlan {
  return { artifacts: [], notImportable: [], warnings: [] }
}

export function mergePlans(plans: ImportPlan[]): ImportPlan {
  return {
    artifacts: plans.flatMap(plan => plan.artifacts),
    notImportable: plans.flatMap(plan => plan.notImportable),
    warnings: plans.flatMap(plan => plan.warnings),
  }
}
