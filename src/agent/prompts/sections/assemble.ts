// The two prompt assemblers (main session, sub-agent), the markers that shape their arrays and the scratchpad element; moved out of prompts.ts.
import { getCwd } from 'src/shared/fs/cwd.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { getCurrentWorktreeSession } from 'src/vcs/git/worktree.js'
import { recordPromptEnv } from 'src/agent/prompts/envDelta.js'
import { getSessionStartDate } from 'src/shared/constants/common.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import type { Tools } from 'src/tools/Tool.js'
import { getAPIProvider } from 'src/providers/model/providers.js'
import { getSkillToolCommands } from 'src/commands/commands.js'
import { getOutputStyleConfig } from 'src/agent/outputStyles/outputStyles.js'
import { getFamilyForLogging } from 'src/agent/prompts/familyAddendums/index.js'
import type { MCPServerConnection } from 'src/mcp/types.js'
import {
  isScratchpadEnabled,
  getScratchpadDir,
} from 'src/agent/scratchpad.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { feature } from 'bun:bundle'
import { shouldUseGlobalCacheScope } from 'src/providers/transport/betas.js'
import {
  systemPromptSection,
  resolveSystemPromptSections,
} from 'src/agent/prompts/systemPromptSections.js'
import { loadMemoryPrompt } from 'src/memory/memdir/memdir.js'
import {
  isResponseChainsEnabled,
  isSubagentNotesEnabled,
  isWorkContractEnabled,
} from 'src/agent/prompts/steeringToggles.js'
import { isV2PromptFamily } from 'src/agent/prompts/toolPromptTier.js'
import { isAntigravityWordingActive } from 'src/agent/prompts/antigravityWording.js'
import { prependBullets } from 'src/agent/prompts/sections/bullets.js'
import {
  getLanguageSection,
  getOutputStyleSection,
  getSimpleIntroSection,
  resolveFamilyAddendum,
} from 'src/agent/prompts/sections/intro.js'
import {
  buildHarnessItems,
  getHarnessSection,
} from 'src/agent/prompts/sections/harness.js'
import {
  getActionsSection,
  getCodingStyleLine,
  getContextManagementSection,
  getTurnDisciplineSection,
  LEAN_TURN_DISCIPLINE_SECTION,
  PRIVACY_SECTION,
  PRONOUNS_SECTION,
} from 'src/agent/prompts/sections/conduct.js'
import { buildWorkContractSections } from 'src/agent/prompts/sections/workContract.js'
import { getSessionSpecificGuidanceSection } from 'src/agent/prompts/sections/guidance.js'
import {
  computeEnvInfo,
  computeSimpleEnvInfo,
} from 'src/agent/prompts/sections/env.js'
import {
  buildSubagentNotes,
  getSubagentBatchingNote,
} from 'src/agent/prompts/sections/subagent.js'
import { getVerbositySection } from 'src/agent/prompts/sections/verbosity.js'

export const CLAUDE_CODE_DOCS_MAP_URL =
  'https://code.claude.com/docs/en/claude_code_docs_map.md'

/**
 * Boundary marker separating static (cross-org cacheable) content from dynamic content.
 * Everything BEFORE this marker in the system prompt array can use scope: 'global'.
 * Everything AFTER contains user/session-specific content and should not be cached.
 *
 * WARNING: Do not remove or reorder this marker without updating cache logic in:
 * - src/providers/transport/api.ts (splitSysPromptPrefix)
 * - src/providers/shims/claude/paramBuilders.ts (buildSystemPromptBlocks)
 */
export const SYSTEM_PROMPT_DYNAMIC_BOUNDARY =
  '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'

/**
 * Marks the one system prompt element that changes every session: the
 * scratchpad, whose path carries the session id. getSystemPrompt emits
 * `[SYSTEM_PROMPT_SESSION_MARKER, <that element>]` last, and
 * splitSysPromptPrefix (src/providers/transport/api.ts) sends the element as
 * a trailing block WITHOUT cache_control. The block before it then renders
 * the same bytes in every session of a project, so its breakpoint is read back
 * across sessions instead of being written again at the 1h price. The message
 * marker still covers the tail within a session.
 *
 * No new breakpoint: a block without cache_control is not one (the billing
 * header is the same shape). Anything that renders the array as text instead
 * of sending it passes it through withoutSystemPromptMarkers.
 */
export const SYSTEM_PROMPT_SESSION_MARKER = '__SYSTEM_PROMPT_SESSION_MARKER__'

/** The system prompt as text: both markers dropped, element order kept. */
export function withoutSystemPromptMarkers(
  parts: readonly string[],
): string[] {
  return parts.filter(
    p =>
      p !== SYSTEM_PROMPT_DYNAMIC_BOUNDARY && p !== SYSTEM_PROMPT_SESSION_MARKER,
  )
}

export async function getSystemPrompt(
  tools: Tools,
  model: string,
  additionalWorkingDirectories?: string[],
  mcpClients?: MCPServerConnection[],
): Promise<string[]> {
  if (isEnvTruthy(process.env.CLAUDIN_SIMPLE)) {
    return [
      `You are Claudin, an open-source coding agent and CLI.\n\nCWD: ${getCwd()}\nDate: ${getSessionStartDate()}`,
    ]
  }

  const cwd = getCwd()
  // The third entry is awaited for its concurrency only: the env-info section
  // is produced by the `env_info_simple` dynamic section below.
  const [skillToolCommands, outputStyleConfig] = await Promise.all([
    getSkillToolCommands(cwd),
    getOutputStyleConfig(),
    computeSimpleEnvInfo(model, additionalWorkingDirectories),
  ])

  const settings = getInitialSettings()
  const enabledTools = new Set(tools.map(_ => _.name))
  // The v2 prompt, for the Anthropic family (isV2PromptFamily). The family
  // depends on the provider, so every section it changes carries it in its
  // cache key: a /provider switch must not serve a section rendered for the
  // other shape.
  const lean = isV2PromptFamily(getFamilyForLogging(model))
  const leanKey = lean ? ':lean' : ''
  // Read once per render: the intro and the harness must agree on the wording.
  const antigravity = isAntigravityWordingActive()

  const dynamicSections = [
    systemPromptSection(`session_guidance${leanKey}`, () =>
      getSessionSpecificGuidanceSection(enabledTools, skillToolCommands, lean),
    ),
    systemPromptSection(`memory${leanKey}`, () =>
      loadMemoryPrompt(lean),
    ),
    systemPromptSection(
      // Key includes the provider: the Claude-family lines inside vary by
      // provider (via getFamilyForLogging), and a memoized section keyed
      // only by model would serve stale content when /provider switches
      // mid-session without a model change.
      `env_info_simple:${model}:${getAPIProvider()}`,
      () => {
        // Frozen once rendered: a later cwd/worktree/directory change is
        // announced at the tail (env_delta), measured against this.
        recordPromptEnv({
          cwd: getCwd(),
          isWorktree: getCurrentWorktreeSession() !== null,
          additionalDirectories: additionalWorkingDirectories ?? [],
        })
        return computeSimpleEnvInfo(model, additionalWorkingDirectories)
      },
    ),
    systemPromptSection('language', () =>
      getLanguageSection(settings.language),
    ),
    systemPromptSection(
      // Antigravity rewords the built-in styles' opener, so the key carries
      // the host: a /provider switch must not serve the other wording.
      `output_style${antigravity ? ':antigravity' : ''}`,
      () => getOutputStyleSection(outputStyleConfig, antigravity),
    ),
    systemPromptSection(
      'summarize_tool_results',
      () => SUMMARIZE_TOOL_RESULTS_SECTION,
    ),
    ...(feature('TOKEN_BUDGET')
      ? [
          // Cached unconditionally — the "When the user specifies..." phrasing
          // makes it a no-op with no budget active. Was DANGEROUS_uncached
          // (toggled on getCurrentTurnTokenBudget()), busting ~20K tokens per
          // budget flip. Not moved to a tail attachment: first-response and
          // budget-continuation paths don't see attachments (#21577).
          systemPromptSection(`token_budget${leanKey}`, () =>
            lean
              ? LEAN_TOKEN_BUDGET_SECTION
              : 'When the user specifies a token target (e.g., "+500k", "spend 2M tokens", "use 1B tokens"), your output token count will be shown each turn. Keep working until you approach the target \u2014 plan your work to fill it productively. The target is a hard minimum, not a suggestion. If you stop early, the system will automatically continue you.',
          ),
        ]
      : []),
    ...(feature('VERBOSITY_STEERING')
      ? [systemPromptSection('verbosity', () => getVerbositySection())]
      : []),
  ]

  // The per-session element (SYSTEM_PROMPT_SESSION_MARKER): the scratchpad
  // path embeds the session id. v2 states it in Claude Code's one line. The
  // id is in the key too: /clear, /new and /resume switch it without clearing
  // the section cache, and the permission check allows the new id's path.
  const [resolvedDynamicSections, [scratchpadSection]] = await Promise.all([
    resolveSystemPromptSections(dynamicSections),
    resolveSystemPromptSections([
      systemPromptSection(`scratchpad${leanKey}:${getSessionId()}`, () =>
        lean ? getScratchpadEnvItem() : getScratchpadInstructions(),
      ),
    ]),
  ])

  return [
    // --- Static content (cacheable) ---
    getSimpleIntroSection(outputStyleConfig, antigravity),
    // v2: the batching rule shrinks to Claude Code's one sentence.
    lean
      ? [
          '# Harness',
          ...prependBullets(buildHarnessItems(false, isResponseChainsEnabled(), antigravity)),
        ].join('\n')
      : getHarnessSection(antigravity),
    outputStyleConfig === null ||
    outputStyleConfig.keepCodingInstructions === true
      ? getCodingStyleLine()
      : null,
    PRONOUNS_SECTION,
    getActionsSection(),
    PRIVACY_SECTION,
    lean ? LEAN_TURN_DISCIPLINE_SECTION : getTurnDisciplineSection(),
    // Static + provider-neutral: no runtime conditionals inside any of
    // these, so they extend the cacheable prefix instead of fragmenting it.
    // The env resolver is the A/B killswitch (see steeringToggles.ts): a
    // process-constant bit, so it yields two possible prefix texts rather than
    // one that flips mid-session, and unset is byte-identical to today.
    ...buildWorkContractSections(
      feature('WORK_CONTRACT') ? isWorkContractEnabled() : false,
      lean,
    ),
    getContextManagementSection(),
    feature('FAMILY_PROMPT_ADDENDUMS') ? resolveFamilyAddendum(model) : null,
    // === BOUNDARY MARKER - DO NOT MOVE OR REMOVE ===
    ...(shouldUseGlobalCacheScope() ? [SYSTEM_PROMPT_DYNAMIC_BOUNDARY] : []),
    // --- Dynamic content (registry-managed) ---
    ...resolvedDynamicSections,
    // --- Per-session content: last, sent uncached ---
    ...(scratchpadSection
      ? [SYSTEM_PROMPT_SESSION_MARKER, scratchpadSection]
      : []),
  ].filter(s => s !== null)
}

export async function enhanceSystemPromptWithEnvDetails(
  existingSystemPrompt: string[],
  model: string,
  additionalWorkingDirectories?: string[],
  enabledToolNames?: ReadonlySet<string>,
): Promise<string[]> {
  const notes = buildSubagentNotes(
    isSubagentNotesEnabled(),
    getSubagentBatchingNote(enabledToolNames),
  )
  const envInfo = await computeEnvInfo(model, additionalWorkingDirectories)
  // A fresh sub-agent's own per-session element, last and uncached as in the
  // main prompt (forks inherit that one). Without it, two Code agents told to
  // write "a scratchpad file" on 2026-11-27 wrote under <repo>/scratchpad/.
  const scratchpad = getScratchpadEnvItem()
  return [
    ...existingSystemPrompt,
    notes,
    envInfo,
    ...(scratchpad ? [SYSTEM_PROMPT_SESSION_MARKER, scratchpad] : []),
  ]
}

/**
 * Returns instructions for using the scratchpad directory if enabled.
 * The scratchpad is a per-session directory where Claude can write temporary files.
 */
export function getScratchpadInstructions(): string | null {
  if (!isScratchpadEnabled()) {
    return null
  }

  const scratchpadDir = getScratchpadDir()

  return `# Scratchpad Directory

IMPORTANT: Always use this scratchpad directory for temporary files instead of \`/tmp\` or other system temp directories:
\`${scratchpadDir}\`

Use this directory for ALL temporary file needs:
- Storing intermediate results or data during multi-step tasks
- Writing temporary scripts or configuration files
- Saving outputs that don't belong in the user's project
- Creating working files during analysis or processing
- Any file that would otherwise go to \`/tmp\`

Only use \`/tmp\` if the user explicitly requests it.

The scratchpad directory is session-specific, isolated from the user's project, and can be used freely without permission prompts.`
}

/**
 * The scratchpad as one line of the environment section, for the v2 prompt:
 * Claude Code's wording with Claudin's guarantee (no permission prompts).
 */
export function getScratchpadEnvItem(): string | null {
  if (!isScratchpadEnabled()) return null
  return `Scratchpad directory: ${getScratchpadDir()} — always use it for temporary files (intermediate results, scripts, outputs that don't belong in the project) instead of \`/tmp\` or other system temp directories; it is session-specific, isolated from the project, and can be used without permission prompts. Only use \`/tmp\` if the user explicitly asks.`
}

/** The token-budget line in the v2 prompt. */
export const LEAN_TOKEN_BUDGET_SECTION = `When the user sets a token target ("+500k", "spend 2M tokens"), your output token count is shown each turn: keep working until you approach it. The target is a minimum, and stopping early gets you continued automatically.`

const SUMMARIZE_TOOL_RESULTS_SECTION = `When working with tool results, write down any important information you might need later in your response, as the original tool result may be cleared later.`
