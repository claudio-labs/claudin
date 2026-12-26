import type Anthropic from '@anthropic-ai/sdk'
import type {
  BetaTool,
  BetaToolUnion,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { createHash } from 'crypto'
import {
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  SYSTEM_PROMPT_SESSION_MARKER,
} from 'src/agent/prompts/prompts.js'
import type { ScopedMcpServerConfig } from 'src/mcp/types.js'
import { CLI_SYSPROMPT_PREFIXES } from 'src/agent/prompts/system.js'
import type { Tool, ToolPermissionContext, Tools } from 'src/tools/Tool.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { isRunInBackgroundHidden } from 'src/tools/AgentTool/prompt.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { withNullableUntil } from 'src/tools/FileEditTool/until.js'
import type { Message } from 'src/shared/types/message.js'
import { isAgentSwarmsEnabled } from 'src/agent/coordinator/agentSwarmsEnabled.js'
import { shouldUseGlobalCacheScope } from 'src/providers/transport/betas.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { CLAUDE_MD_CONTEXT_KEY } from 'src/memory/instructions/claudeMdDelta.js'
import { GIT_STATUS_CONTEXT_KEY } from 'src/vcs/git/gitStatusDelta.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from 'src/providers/model/providers.js'
import { isRealFirstPartyEndpoint } from 'src/providers/transport/adoptedBetas.js'
import { jsonStringify } from 'src/platform/slowOperations.js'
import type { SystemPrompt } from 'src/agent/systemPromptType.js'
import { getToolSchemaCache } from 'src/agent/tools/toolSchemaCache.js'
import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'

// Extended BetaTool type with defer_loading support
type BetaToolWithExtras = BetaTool & {
  defer_loading?: boolean
  cache_control?: {
    type: 'ephemeral'
    scope?: 'global' | 'org'
    ttl?: '5m' | '1h'
  }
  eager_input_streaming?: boolean
}

export type CacheScope = 'global' | 'org'
export type SystemPromptBlock = {
  text: string
  cacheScope: CacheScope | null
}

// Fields to filter from tool schemas when swarms are not enabled. The Agent
// tool's `name` is not here: it also addresses a background agent, so it
// follows run_in_background instead (backgroundOnlyFields).
const SWARM_FIELDS_BY_TOOL: Record<string, string[]> = {
  [EXIT_PLAN_MODE_V2_TOOL_NAME]: ['launchSwarm', 'teammateCount'],
  [AGENT_TOOL_NAME]: ['team_name', 'mode'],
}

/**
 * The Agent fields only a background agent uses, dropped where none can run
 * (`-p`, background tasks off) — the rule the Agent description follows.
 * Decided per request, not in the zod schema: that is evaluated while
 * AgentTool.tsx loads, before the session is known to be interactive. `name`
 * stays for an agent team, whose teammates are spawned by it.
 */
function backgroundOnlyFields(toolName: string): string[] {
  if (toolName !== AGENT_TOOL_NAME || !isRunInBackgroundHidden()) return []
  return isAgentSwarmsEnabled() ? ['run_in_background'] : ['run_in_background', 'name']
}

/** The input-schema fields this session cannot use, for toolToAPISchema to drop. */
function hiddenSchemaFields(toolName: string): string[] {
  return [
    ...(isAgentSwarmsEnabled() ? [] : (SWARM_FIELDS_BY_TOOL[toolName] ?? [])),
    ...backgroundOnlyFields(toolName),
  ]
}

function filterFieldsFromSchema(
  schema: Anthropic.Tool.InputSchema,
  fieldsToRemove: string[],
): Anthropic.Tool.InputSchema {
  if (fieldsToRemove.length === 0) {
    return schema
  }

  // Clone the schema to avoid mutating the original
  const filtered = { ...schema }
  const props = filtered.properties
  if (props && typeof props === 'object') {
    const filteredProps = { ...(props as Record<string, unknown>) }
    for (const field of fieldsToRemove) {
      delete filteredProps[field]
    }
    filtered.properties = filteredProps

    // Keep `required` in sync after removing properties
    if (Array.isArray(filtered.required)) {
      filtered.required = filtered.required.filter(
        (key: string) => key in filteredProps,
      )
    }
  }

  return filtered
}

/**
 * Ensure `required` only lists keys present in `properties`.
 * MCP servers may emit schemas where these are out of sync, causing
 * API 400 errors ("Extra required key supplied").
 * Recurses into nested object schemas.
 */
function sanitizeSchemaRequired(
  schema: Anthropic.Tool.InputSchema,
): Anthropic.Tool.InputSchema {
  if (!schema || typeof schema !== 'object') {
    return schema
  }

  const result = { ...schema }
  const props = result.properties as Record<string, unknown> | undefined

  if (props && Array.isArray(result.required)) {
    result.required = result.required.filter(
      (key: string) => key in props,
    )
  }

  // Recurse into nested object properties
  if (props) {
    const sanitizedProps = { ...props }
    for (const [key, value] of Object.entries(sanitizedProps)) {
      if (
        value &&
        typeof value === 'object' &&
        (value as Record<string, unknown>).type === 'object'
      ) {
        sanitizedProps[key] = sanitizeSchemaRequired(
          value as Anthropic.Tool.InputSchema,
        )
      }
    }
    result.properties = sanitizedProps
  }

  return result
}

export async function toolToAPISchema(
  tool: Tool,
  options: {
    getToolPermissionContext: () => Promise<ToolPermissionContext>
    tools: Tools
    agents: AgentDefinition[]
    allowedAgentTypes?: string[]
    model?: string
    /** When true, mark this tool with defer_loading for tool search */
    deferLoading?: boolean
    cacheControl?: {
      type: 'ephemeral'
      scope?: 'global' | 'org'
      ttl?: '5m' | '1h'
    }
  },
): Promise<BetaToolUnion> {
  // Session-stable base schema: name, description, input_schema,
  // eager_input_streaming. These are computed once per session and cached to
  // prevent tool.prompt() drift from churning the serialized tool array bytes.
  // See toolSchemaCache.ts for rationale.
  //
  // Cache key includes inputJSONSchema when present. StructuredOutput instances
  // share the name 'StructuredOutput' but carry different schemas per workflow
  // call — name-only keying returned a stale schema (5.4% → 51% err rate, see
  // PR#25424). MCP tools also set inputJSONSchema but each has a stable schema,
  // so including it preserves their cache stability.
  const cacheKey =
    'inputJSONSchema' in tool && tool.inputJSONSchema
      ? `${tool.name}:${jsonStringify(tool.inputJSONSchema)}`
      : tool.name
  const cache = getToolSchemaCache()
  let base = cache.get(cacheKey)
  if (!base) {
    // Use tool's JSON schema directly if provided, otherwise convert Zod schema
    let input_schema = (
      'inputJSONSchema' in tool && tool.inputJSONSchema
        ? sanitizeSchemaRequired(tool.inputJSONSchema as Anthropic.Tool.InputSchema)
        : zodToJsonSchema(tool.inputSchema)
    ) as Anthropic.Tool.InputSchema

    // Drop what this session cannot use: team fields outside an agent team,
    // background-only Agent fields where no background agent can run.
    input_schema = filterFieldsFromSchema(input_schema, hiddenSchemaFields(tool.name))

    base = {
      name: tool.name,
      description: await tool.prompt({
        getToolPermissionContext: options.getToolPermissionContext,
        tools: options.tools,
        agents: options.agents,
        allowedAgentTypes: options.allowedAgentTypes,
      }),
      input_schema,
    }

    // Enable fine-grained tool streaming via per-tool API field.
    // Without FGTS, the API buffers entire tool input parameters before sending
    // input_json_delta events, causing multi-minute hangs on large tool inputs.
    // Gated to direct api.anthropic.com: proxies (LiteLLM etc.) and Bedrock/Vertex
    // with Claude 4.5 reject this field with 400. See GH#32742, PR #21729.
    if (
      getAPIProvider() === 'firstParty' &&
      isFirstPartyAnthropicBaseUrl() &&
      isEnvTruthy(process.env.CLAUDIN_ENABLE_FINE_GRAINED_TOOL_STREAMING)
    ) {
      base.eager_input_streaming = true
    }

    cache.set(cacheKey, base)
  }

  // Per-request overlay: defer_loading and cache_control vary by call
  // (tool search defers different tools per turn; cache markers move).
  // Explicit field copy avoids mutating the cached base and sidesteps
  // BetaTool.cache_control's `| null` clashing with our narrower type.
  const schema: BetaToolWithExtras = {
    name: base.name,
    description: base.description,
    input_schema:
      tool.name === FILE_EDIT_TOOL_NAME && isRealFirstPartyEndpoint()
        ? withNullableUntil(base.input_schema)
        : base.input_schema,
    ...(base.eager_input_streaming && { eager_input_streaming: true }),
  }

  // Add defer_loading if requested (for tool search feature)
  if (options.deferLoading) {
    schema.defer_loading = true
  }

  if (options.cacheControl) {
    schema.cache_control = options.cacheControl
  }

  // CLAUDIN_DISABLE_EXPERIMENTAL_BETAS is the kill switch for beta API
  // shapes. Proxy gateways (ANTHROPIC_BASE_URL → LiteLLM → Bedrock) reject
  // fields like defer_loading with "Extra inputs are not permitted". The gates
  // above each field are scattered and not all provider-aware, so this strips
  // everything not in the base-tool allowlist at the one choke point all tool
  // schemas pass through — including fields added in the future.
  // cache_control is allowlisted: the base {type: 'ephemeral'} shape is
  // standard prompt caching (Bedrock/Vertex supported); the beta sub-fields
  // (scope, ttl) are already gated upstream by shouldIncludeFirstPartyOnlyBetas
  // which independently respects this kill switch.
  // github.com/anthropics/claude-code/issues/20031
  if (isEnvTruthy(process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS)) {
    const allowed = new Set([
      'name',
      'description',
      'input_schema',
      'cache_control',
    ])
    // defer_loading is a beta shape, but its presence here means tool search
    // already decided to defer this tool — and that path is provider-gated
    // upstream (getToolSearchMode → isToolSearchEnabled only turn it on for
    // genuine first-party Anthropic or an explicit ENABLE_TOOL_SEARCH opt-in).
    // So keep it; stripping would silently send every "deferred" tool inline
    // at full token cost. It is never present on a provider that rejects it.
    const keepDeferLoading = 'defer_loading' in schema
    if (keepDeferLoading) allowed.add('defer_loading')
    // eager_input_streaming — fine-grained tool streaming, which cli.tsx turns
    // on by default — is set above only for first-party requests, and the
    // real endpoint accepts it. Stripping it here quietly cancelled that
    // default for everyone; only a proxy reached through ANTHROPIC_BASE_URL,
    // which the profile check above cannot see, still loses it.
    const keepEagerStreaming =
      'eager_input_streaming' in schema && isRealFirstPartyEndpoint()
    if (keepEagerStreaming) allowed.add('eager_input_streaming')
    const stripped = Object.keys(schema).filter(k => !allowed.has(k))
    if (stripped.length > 0) {
      logStripOnce(stripped)
      return {
        name: schema.name,
        description: schema.description,
        input_schema: schema.input_schema,
        ...(schema.cache_control && { cache_control: schema.cache_control }),
        ...(keepDeferLoading && {
          defer_loading: (schema as { defer_loading?: boolean }).defer_loading,
        }),
        // Read back from `allowed`, so the set above is the one decision.
        ...(allowed.has('eager_input_streaming') && { eager_input_streaming: true }),
      }
    }
  }

  // Note: We cast to BetaTool but the extra fields are still present at runtime
  // and will be serialized in the API request, even though they're not in the SDK's
  // BetaTool type definition. This is intentional for beta features.
  return schema as BetaTool
}

let loggedStrip = false
function logStripOnce(stripped: string[]): void {
  if (loggedStrip) return
  loggedStrip = true
  logForDebugging(
    `[betas] Stripped from tool schemas: [${stripped.join(', ')}] (CLAUDIN_DISABLE_EXPERIMENTAL_BETAS=1)`,
  )
}

/**
 * Log stats about first block for analyzing prefix matching config
 * (see https://console.statsig.com/4aF3Ewatb6xPVpCwxb5nA3/dynamic_configs/claude_cli_system_prompt_prefixes)
 */
export function logAPIPrefix(systemPrompt: SystemPrompt): void {
  const [firstSyspromptBlock] = splitSysPromptPrefix(systemPrompt)
  const firstSystemPrompt = firstSyspromptBlock?.text
}

/**
 * Split system prompt blocks by content type for API matching and cache control.
 * See https://console.statsig.com/4aF3Ewatb6xPVpCwxb5nA3/dynamic_configs/claude_cli_system_prompt_prefixes
 *
 * Behavior depends on feature flags and options:
 *
 * 1. MCP tools present (skipGlobalCacheForSystemPrompt=true):
 *    Returns up to 3 blocks with org-level caching (no global cache on system prompt):
 *    - Attribution header (cacheScope=null)
 *    - System prompt prefix (cacheScope='org')
 *    - Everything else concatenated (cacheScope='org')
 *
 * 2. Global cache mode with boundary marker (1P only, boundary found):
 *    Returns up to 4 blocks:
 *    - Attribution header (cacheScope=null)
 *    - System prompt prefix (cacheScope=null)
 *    - Static content before boundary (cacheScope='global')
 *    - Dynamic content after boundary (cacheScope=null)
 *
 * 3. Default mode (3P providers, or boundary missing):
 *    Returns up to 3 blocks with org-level caching:
 *    - Attribution header (cacheScope=null)
 *    - System prompt prefix (cacheScope='org')
 *    - Everything else concatenated (cacheScope='org')
 *
 * In every mode the element after SYSTEM_PROMPT_SESSION_MARKER (the
 * scratchpad, whose path carries the session id) is taken out and appended
 * as one more block with cacheScope=null, so the blocks before it render the
 * same bytes in every session. A null-scope block carries no cache_control,
 * so the breakpoint count does not change.
 */
export function splitSysPromptPrefix(
  systemPrompt: SystemPrompt,
  options?: { skipGlobalCacheForSystemPrompt?: boolean },
): SystemPromptBlock[] {
  const { rest, sessionBlocks } = takeSessionElements(systemPrompt)
  return [
    ...splitStableSysPrompt(rest, options),
    ...sessionBlocks.map(text => ({ text, cacheScope: null })),
  ]
}

/** Removes each SYSTEM_PROMPT_SESSION_MARKER and the element after it. */
function takeSessionElements(systemPrompt: readonly string[]): {
  rest: string[]
  sessionBlocks: string[]
} {
  const rest: string[] = []
  const sessionBlocks: string[] = []
  for (let i = 0; i < systemPrompt.length; i++) {
    const block = systemPrompt[i]!
    if (block !== SYSTEM_PROMPT_SESSION_MARKER) {
      rest.push(block)
      continue
    }
    const next = systemPrompt[++i]
    if (next) sessionBlocks.push(next)
  }
  return { rest, sessionBlocks }
}

function splitStableSysPrompt(
  systemPrompt: readonly string[],
  options?: { skipGlobalCacheForSystemPrompt?: boolean },
): SystemPromptBlock[] {
  const useGlobalCacheFeature = shouldUseGlobalCacheScope()
  if (useGlobalCacheFeature && options?.skipGlobalCacheForSystemPrompt) {

    // Filter out boundary marker, return blocks without global scope
    let attributionHeader: string | undefined
    let systemPromptPrefix: string | undefined
    const rest: string[] = []

    for (const prompt of systemPrompt) {
      if (!prompt) continue
      if (prompt === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue // Skip boundary
      if (prompt.startsWith('x-anthropic-billing-header')) {
        attributionHeader = prompt
      } else if (CLI_SYSPROMPT_PREFIXES.has(prompt)) {
        systemPromptPrefix = prompt
      } else {
        rest.push(prompt)
      }
    }

    const result: SystemPromptBlock[] = []
    if (attributionHeader) {
      result.push({ text: attributionHeader, cacheScope: null })
    }
    if (systemPromptPrefix) {
      result.push({ text: systemPromptPrefix, cacheScope: 'org' })
    }
    const restJoined = rest.join('\n\n')
    if (restJoined) {
      result.push({ text: restJoined, cacheScope: 'org' })
    }
    return result
  }

  if (useGlobalCacheFeature) {
    const boundaryIndex = systemPrompt.findIndex(
      s => s === SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
    )
    if (boundaryIndex !== -1) {
      let attributionHeader: string | undefined
      let systemPromptPrefix: string | undefined
      const staticBlocks: string[] = []
      const dynamicBlocks: string[] = []

      for (let i = 0; i < systemPrompt.length; i++) {
        const block = systemPrompt[i]
        if (!block || block === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue

        if (block.startsWith('x-anthropic-billing-header')) {
          attributionHeader = block
        } else if (CLI_SYSPROMPT_PREFIXES.has(block)) {
          systemPromptPrefix = block
        } else if (i < boundaryIndex) {
          staticBlocks.push(block)
        } else {
          dynamicBlocks.push(block)
        }
      }

      const result: SystemPromptBlock[] = []
      if (attributionHeader)
        result.push({ text: attributionHeader, cacheScope: null })
      if (systemPromptPrefix)
        result.push({ text: systemPromptPrefix, cacheScope: null })
      const staticJoined = staticBlocks.join('\n\n')
      if (staticJoined)
        result.push({ text: staticJoined, cacheScope: 'global' })
      const dynamicJoined = dynamicBlocks.join('\n\n')
      if (dynamicJoined) result.push({ text: dynamicJoined, cacheScope: null })


      return result
    }
  }
  let attributionHeader: string | undefined
  let systemPromptPrefix: string | undefined
  const rest: string[] = []

  for (const block of systemPrompt) {
    if (!block) continue

    if (block.startsWith('x-anthropic-billing-header')) {
      attributionHeader = block
    } else if (CLI_SYSPROMPT_PREFIXES.has(block)) {
      systemPromptPrefix = block
    } else {
      rest.push(block)
    }
  }

  const result: SystemPromptBlock[] = []
  if (attributionHeader)
    result.push({ text: attributionHeader, cacheScope: null })
  if (systemPromptPrefix)
    result.push({ text: systemPromptPrefix, cacheScope: 'org' })
  const restJoined = rest.join('\n\n')
  if (restJoined) result.push({ text: restJoined, cacheScope: 'org' })
  return result
}

export function appendSystemContext(
  systemPrompt: SystemPrompt,
  context: { [k: string]: string },
): string[] {
  // WHY: byte-identity required for implicit prefix caching in
  // OpenAI/Kimi/DeepSeek and for Anthropic cache_control breakpoints.
  // Emit keys in a deterministic (sorted) order so spurious insertion-
  // order differences across rebuilds don't bust the cache prefix.
  const filtered = filterStaticDedupKeys(context)
  const sortedKeys = Object.keys(filtered).sort()
  if (sortedKeys.length === 0) return [...systemPrompt].filter(Boolean)
  return [
    ...systemPrompt,
    sortedKeys.map(key => `${key}: ${filtered[key]}`).join('\n'),
  ].filter(Boolean)
}

export function prependUserContext(
  messages: Message[],
  context: { [k: string]: string },
): Message[] {
  if (process.env.NODE_ENV === 'test') {
    return messages
  }

  // WHY: byte-identity required for implicit prefix caching in
  // OpenAI/Kimi/DeepSeek. Static-dedup (claudeMd) is emitted via the
  // claude_md_delta attachment pipeline; suppress it here so the two
  // paths don't double-announce.
  const filtered = filterStaticDedupKeys(context)
  const sortedKeys = Object.keys(filtered).sort()
  if (sortedKeys.length === 0) {
    return messages
  }

  // The date is a sentence of its own ("Today's date is …"), sent bare the
  // way Claude Code 2.1.284 sends it; any other key keeps its heading.
  return [
    createUserMessage({
      content: `<system-reminder>\n${sortedKeys
        .map(key =>
          key === 'currentDate' ? filtered[key] : `# ${key}\n${filtered[key]}`,
        )
        .join('\n')}\n</system-reminder>\n`,
      isMeta: true,
    }),
    ...messages,
  ]
}

/**
 * Strip the context keys that are emitted via the delta attachment
 * pipeline so we don't double-announce the same content. Each
 * participating delta module exports its own `*_CONTEXT_KEY` — adding
 * a new dedup delta is a single-file change there, no edits required
 * here.
 */
const STATIC_DEDUP_CONTEXT_KEYS = [
  CLAUDE_MD_CONTEXT_KEY,
  GIT_STATUS_CONTEXT_KEY,
] as const

function filterStaticDedupKeys(context: {
  [k: string]: string
}): { [k: string]: string } {
  const out: { [k: string]: string } = {}
  for (const key of Object.keys(context)) {
    if ((STATIC_DEDUP_CONTEXT_KEYS as readonly string[]).includes(key)) continue
    out[key] = context[key]!
  }
  return out
}
