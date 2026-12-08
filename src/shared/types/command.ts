import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { UUID } from 'crypto'
import type { CanUseToolFn } from 'src/permissions/useCanUseTool.js'
import type { CompactionResult } from 'src/agent/compact/compact.js'
import type { ScopedMcpServerConfig } from 'src/mcp/types.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import type { EffortValue } from 'src/providers/effort/effort.js'
import type { IDEExtensionInstallationStatus, IdeType } from 'src/platform/ide/ide.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import type { HooksSettings } from 'src/platform/settings/types.js'
import type { ThemeName } from 'src/terminal/theme/theme.js'
import type { LogOption } from 'src/shared/types/logs.js'
import type { Message } from 'src/shared/types/message.js'
import type { PluginManifest } from 'src/shared/types/plugin.js'

export type LocalCommandResult =
  | { type: 'text'; value: string }
  | {
      type: 'compact'
      compactionResult: CompactionResult
      displayText?: string
    }
  | { type: 'skip' } // Skip messages

/** One positional argument of an MCP prompt, in `argNames` order. */
export type PromptArgumentSpec = {
  name: string
  required: boolean
  description?: string
}

/**
 * Values the server offers for `argName` given what the user has typed of it
 * and the arguments already filled in (MCP `completion/complete`). Resolves to
 * [] when it has none; it never rejects.
 */
export type PromptArgumentValues = (
  argName: string,
  partial: string,
  filledArgs: Readonly<Record<string, string>>,
) => Promise<string[]>

export type PromptCommand = {
  type: 'prompt'
  progressMessage: string
  contentLength: number // Length of command content in characters (used for token estimation)
  argNames?: string[]
  // MCP prompts only: per-argument metadata for the prompt-input hint, and
  // the server's value completions when it declares `completions`
  argSpecs?: PromptArgumentSpec[]
  argumentValues?: PromptArgumentValues
  allowedTools?: string[]
  model?: string
  source: SettingSource | 'builtin' | 'mcp' | 'plugin' | 'bundled'
  pluginInfo?: {
    pluginManifest: PluginManifest
    repository: string
  }
  disableNonInteractive?: boolean
  // Hooks to register when this skill is invoked
  hooks?: HooksSettings
  // Base directory for skill resources (used to set CLAUDIN_PLUGIN_ROOT environment variable for skill hooks)
  skillRoot?: string
  // The other agent whose project directory this was read from in place
  // ('claude', 'opencode'…); absent for Claudin's own
  foreignAgent?: string
  // Execution context: 'inline' (default) or 'fork' (run as sub-agent)
  // 'inline' = skill content expands into the current conversation
  // 'fork' = skill runs in a sub-agent with separate context and token budget
  context?: 'inline' | 'fork'
  // Agent type to use when forked (e.g., 'Bash', 'code')
  // Only applicable when context is 'fork'
  agent?: string
  // Run the fork as a background agent (`background: true`); only applicable
  // when context is 'fork'. See src/tools/SkillTool/backgroundSkill.ts.
  background?: boolean
  // The directory a dynamically discovered skill applies to, relative to the
  // project (`apps/web`); set on the names scopedSkills.ts offers it under.
  scope?: string
  effort?: EffortValue
  // Glob patterns for file paths this skill applies to
  // When set, the skill is only visible after the model touches matching files
  paths?: string[]
  getPromptForCommand(
    args: string,
    context: ToolUseContext,
  ): Promise<ContentBlockParam[]>
}

/**
 * The call signature for a local command implementation.
 */
export type LocalCommandCall = (
  args: string,
  context: LocalJSXCommandContext,
) => Promise<LocalCommandResult>

/**
 * Module shape returned by load() for lazy-loaded local commands.
 */
export type LocalCommandModule = {
  call: LocalCommandCall
}

type LocalCommand = {
  type: 'local'
  supportsNonInteractive: boolean
  load: () => Promise<LocalCommandModule>
}

export type LocalJSXCommandContext = ToolUseContext & {
  canUseTool?: CanUseToolFn
  setMessages: (updater: (prev: Message[]) => Message[]) => void
  options: {
    dynamicMcpConfig?: Record<string, ScopedMcpServerConfig>
    ideInstallationStatus: IDEExtensionInstallationStatus | null
    theme: ThemeName
  }
  onChangeAPIKey: () => void
  onChangeDynamicMcpConfig?: (
    config: Record<string, ScopedMcpServerConfig>,
  ) => void
  onInstallIDEExtension?: (ide: IdeType) => void
  resume?: (
    sessionId: UUID,
    log: LogOption,
    entrypoint: ResumeEntrypoint,
    options?: ResumeOptions,
  ) => Promise<void>
  /**
   * Stops what the session being left still runs — its turn, its background
   * agents and its queued prompts. `keepRunning` spares the agents.
   */
  stopForegroundWork?: (keepRunning?: boolean) => void
  /**
   * Hands the running turn to a background task. Resolves once that task
   * holds the conversation, so the caller may then clear it.
   */
  backgroundTurn?: () => Promise<void>
}

export type ResumeOptions = {
  /** Leave the work of the session being left running instead of stopping it. */
  keepRunning?: boolean
}

export type ResumeEntrypoint =
  | 'cli_flag'
  | 'slash_command_picker'
  | 'slash_command_session_id'
  | 'slash_command_title'
  | 'fork'

export type CommandResultDisplay = 'skip' | 'system' | 'user'

/**
 * Callback when a command completes.
 * @param result - Optional user-visible message to display
 * @param options - Optional configuration for command completion
 * @param options.display - How to display the result: 'skip' | 'system' | 'user' (default)
 * @param options.shouldQuery - If true, send messages to the model after command completes
 * @param options.metaMessages - Additional messages to insert as isMeta (model-visible but hidden)
 */
export type LocalJSXCommandOnDone = (
  result?: string,
  options?: {
    display?: CommandResultDisplay
    shouldQuery?: boolean
    metaMessages?: string[]
    nextInput?: string
    submitNextInput?: boolean
  },
) => void

/**
 * The call signature for a local JSX command implementation.
 */
export type LocalJSXCommandCall = (
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  args: string,
) => Promise<React.ReactNode>

/**
 * Module shape returned by load() for lazy-loaded commands.
 */
export type LocalJSXCommandModule = {
  call: LocalJSXCommandCall
}

type LocalJSXCommand = {
  type: 'local-jsx'
  /**
   * Opt-in to headless (-p / SDK) execution. Most local-jsx commands render
   * Ink UI and stay interactive-only (the default), but commands whose call()
   * always resolves via onDone without returning JSX (e.g. /goal) work fine
   * headless — processSlashCommand already resolves with empty messages when
   * JSX is returned in a non-interactive session.
   */
  supportsNonInteractive?: boolean
  /**
   * Lazy-load the command implementation.
   * Returns a module with a call() function.
   * This defers loading heavy dependencies until the command is invoked.
   */
  load: () => Promise<LocalJSXCommandModule>
}

/**
 * Declares which auth/provider environments a command is available in.
 *
 * This is separate from `isEnabled()`:
 *   - `availability` = who can use this (auth/provider requirement, static)
 *   - `isEnabled()`  = is this turned on right now (GrowthBook, platform, env vars)
 *
 * Commands without `availability` are available everywhere.
 * Commands with `availability` are only shown if the user matches at least one
 * of the listed auth types. See meetsAvailabilityRequirement() in commands.ts.
 *
 * Example: `availability: ['claude-ai', 'console']` shows the command to
 * claude.ai subscribers and direct Console API key users (api.anthropic.com),
 * but hides it from Bedrock/Vertex/Foundry users and custom base URL users.
 */
export type CommandAvailability =
  // claude.ai OAuth subscriber (Pro/Max/Team/Enterprise via claude.ai)
  | 'claude-ai'
  // Console API key user (direct api.anthropic.com, not via claude.ai OAuth)
  | 'console'

export type CommandBase = {
  availability?: CommandAvailability[]
  description: string
  hasUserSpecifiedDescription?: boolean
  /** Defaults to true. Only set when the command has conditional enablement (feature flags, env checks, etc). */
  isEnabled?: () => boolean
  /** Defaults to false. Only set when the command should be hidden from typeahead/help. */
  isHidden?: boolean
  name: string
  aliases?: string[]
  isMcp?: boolean
  argumentHint?: string // Hint text for command arguments (displayed in gray after command)
  whenToUse?: string // From the "Skill" spec. Detailed usage scenarios for when to use this command
  version?: string // Version of the command/skill
  disableModelInvocation?: boolean // Whether to disable this command from being invoked by models
  userInvocable?: boolean // Whether users can invoke this skill by typing /skill-name
  loadedFrom?:
    | 'commands_DEPRECATED'
    | 'skills'
    | 'plugin'
    | 'managed'
    | 'bundled'
    | 'mcp' // Where the command was loaded from
  kind?: 'workflow' // Distinguishes workflow-backed commands (badged in autocomplete)
  immediate?: boolean // If true, command executes immediately without waiting for a stop point (bypasses queue)
  /**
   * If true, this command's local-JSX dialog asks for a dedicated fullscreen
   * surface. `FullscreenLayout` then picks the arrangement from the width: a
   * side panel beside the chat when there is room, and a full takeover (no
   * transcript peek, no ▔ divider) when there is not. Ignored inline, where
   * there is no modal slot to grow.
   */
  fullscreenPanel?: boolean
  /**
   * If true, this command's local-JSX dialog is drawn for the fullscreen
   * layout, and an inline session takes a fullscreen lease for as long as it
   * is open: it visits the alt screen and comes back to the main screen, with
   * its scrollback intact, when the dialog closes
   * (src/terminal/render/fullscreen.ts). Where no lease is to be had it opens
   * inline as before.
   */
  fullscreenLayout?: boolean
  isSensitive?: boolean // If true, args are redacted from the conversation history
  /** Defaults to `name`. Only override when the displayed name differs (e.g. plugin prefix stripping). */
  userFacingName?: () => string
}

export type Command = CommandBase &
  (PromptCommand | LocalCommand | LocalJSXCommand)

/** Resolves the user-visible name, falling back to `cmd.name` when not overridden. */
export function getCommandName(cmd: CommandBase): string {
  return cmd.userFacingName?.() ?? cmd.name
}

/** Resolves whether the command is enabled, defaulting to true. */
export function isCommandEnabled(cmd: CommandBase): boolean {
  return cmd.isEnabled?.() ?? true
}
