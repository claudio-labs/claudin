// Per-turn injection attachments: deltas (claudemd, git-status, memory,
// mcp-instructions, deferred-tools, agent-listing), small reminders
// (critical-system-reminder, output-style, team-context), token/cost
// gauges (token-usage, output-token-usage, max-budget), and ad-hoc
// signals (date-change, ultrathink-effort, context-efficiency).
//
// Extracted from src/agent/attachments/attachments.ts as part of the attachments split.
import {
  toolMatchesName,
  type Tools,
  type ToolUseContext,
} from 'src/tools/Tool.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { formatAgentLine } from 'src/tools/AgentTool/prompt.js'
import { filterAgentsByMcpRequirements } from 'src/tools/AgentTool/loadAgentsDir.js'
import { filterDeniedAgents } from 'src/permissions/permissions.js'
import { mcpInfoFromString } from 'src/mcp/mcpStringUtils.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import { getLocalISODate } from 'src/shared/constants/common.js'
import {
  getLastEmittedDate,
  setLastEmittedDate,
  getCurrentTurnTokenBudget,
  getTotalOutputTokens,
  getTurnOutputTokens,
  getCachedClaudeMdByPlace,
  getOriginalCwd,
  setCachedClaudeMdContent,
} from 'src/platform/bootstrap/state.js'
import { getCostSinceRestoreUSD } from 'src/agent/cost-tracker.js'
import {
  hasUltrathinkKeyword,
  isUltrathinkEnabled,
} from 'src/agent/context/thinking.js'
import {
  extractDiscoveredToolNames,
  getDeferredToolsDelta,
  getToolSearchMode,
  isDeferredToolsDeltaActive,
  maybeLatchLegacyDeferredAnnouncement,
  isToolSearchEnabledOptimistic,
  isToolSearchToolAvailable,
  modelSupportsToolReference,
  type DeferredToolsDeltaScanContext,
} from 'src/agent/tools/toolSearch.js'
import { getMcpInstructionsDelta } from 'src/mcp/mcpInstructionsDelta.js'
import { commandBelongsToServer } from 'src/mcp/serverLookup.js'
import type { ConnectedMCPServer, MCPServerConnection } from 'src/mcp/types.js'
// prompt.ts is import-free: naming the tool costs nothing at load time.
import { LIST_MCP_RESOURCES_TOOL_NAME } from 'src/tools/ListMcpResourcesTool/prompt.js'
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js'
import { isDeferredTool } from 'src/tools/ToolSearchTool/prompt.js'
import { getClaudeMdDelta } from 'src/memory/instructions/claudeMdDelta.js'
import {
  type ClaudeMdBlock,
  getMemoryFiles,
  joinClaudeMdBlocks,
  type MemoryFileInfo,
} from 'src/memory/instructions/claudemd.js'
import { countIndexEntries } from 'src/memory/memdir/memdir.js'
import {
  isMemoryFileType,
  isMemoryIndex,
  scopeOfMemoryType,
} from 'src/memory/memdir/memoryScopes.js'
import { getDisplayPath } from 'src/shared/fs/file.js'
import type { MemoryType } from 'src/memory/memdir/types.js'
import { getGitStatusDelta } from 'src/vcs/git/gitStatusDelta.js'
import { getEnvDelta, getPromptEnv } from 'src/agent/prompts/envDelta.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { getBranch } from 'src/vcs/git/git.js'
import { inMainCheckout } from 'src/vcs/git/checkouts.js'
import { getCurrentWorktreeSession } from 'src/vcs/git/worktree.js'
import { getKnownStack } from 'src/vcs/stack/prStack.js'
import { getStackDelta } from 'src/vcs/stack/stackDelta.js'
import { getSystemContext, loadClaudeMdBlocks } from 'src/agent/context.js'
import {
  getAgentName,
  getAgentId,
  getTeamName,
} from 'src/agent/coordinator/teammate.js'
import {
  tokenCountFromLastAPIResponse,
} from 'src/agent/context/tokens.js'
import { getEffectiveContextWindowSize } from 'src/agent/compact/autoCompact.js'
import { isEnvTruthy, getClaudinConfigHomeDir } from 'src/shared/envUtils.js'
import { feature } from 'bun:bundle'
import type { Message } from 'src/shared/types/message.js'
import type {
  Attachment,
  MemoryIndexSummary,
} from 'src/agent/attachments/types.js'

/**
 * Detects when the local date has changed since the last turn (user coding
 * past midnight) and emits an attachment to notify the model.
 *
 * The date_change attachment is appended at the tail of the conversation,
 * so the model learns the new date without mutating the cached prefix.
 * messages[0] (from getUserContext → prependUserContext) intentionally
 * keeps the stale date — clearing that cache would regenerate the prefix
 * and turn the entire conversation into cache_creation on the next turn
 * (~920K effective tokens per midnight crossing per overnight session).
 *
 * Exported for testing — regression guard for the cache-clear removal.
 */
export function getDateChangeAttachments(
  toolUseContext: Pick<ToolUseContext, 'agentId'>,
): Attachment[] {
  // Main thread only, and the gate sits ahead of the one-shot read on
  // purpose. lastEmittedDate is a single process-global slot: a sub-agent
  // reaching this first would emit the notice into its own throwaway context
  // AND record the new date, so the parent — whose transcript the
  // date-sensitive work actually lives in — would never be told (#227). Same
  // swallow the plan/auto exit notices had (#224).
  if (toolUseContext.agentId) return []

  const currentDate = getLocalISODate()
  const lastDate = getLastEmittedDate()

  if (lastDate === null) {
    // First turn — just record, no attachment needed
    setLastEmittedDate(currentDate)
    return []
  }

  if (currentDate === lastDate) {
    return []
  }

  setLastEmittedDate(currentDate)

  return [{ type: 'date_change', newDate: currentDate }]
}

export function getUltrathinkEffortAttachment(input: string | null): Attachment[] {
  if (!isUltrathinkEnabled() || !input || !hasUltrathinkKeyword(input)) {
    return []
  }
  return [{ type: 'ultrathink_effort', level: 'high' }]
}

// Exported for compact.ts — the gate must be identical at both call sites.
export function getDeferredToolsDeltaAttachment(
  tools: Tools,
  model: string,
  messages: Message[] | undefined,
  scanContext?: DeferredToolsDeltaScanContext,
): Attachment[] {
  // The attachments pipeline runs BEFORE queryModel's latch call — settle
  // the legacy-session latch here first, or the first request of a
  // legacy-resumed session would inject the full deferred pool as a
  // persisted delta attachment AND emit the legacy prepend post-latch.
  // Subagent histories never settle the (process-wide) latch — see
  // LegacyLatchScanOptions.
  maybeLatchLegacyDeferredAnnouncement(messages ?? [], {
    subagent:
      scanContext?.callSite === 'attachments_subagent' ||
      Boolean(scanContext?.subagent),
  })
  // "Active", not just "enabled": sessions latched to the legacy prepend
  // format (resumed with a warm pre-flip cache) must not also receive
  // delta attachments — the two announcement mechanisms are exclusive.
  if (!isDeferredToolsDeltaActive()) return []
  if (!toolsWaitForSearch(tools, model)) return []
  const delta = getDeferredToolsDelta(tools, messages ?? [])
  if (!delta) return []
  return [{ type: 'deferred_tools_delta', ...delta }]
}

/**
 * Whether this thread loads its deferred tools through ToolSearch. The checks
 * mirror the sync parts of isToolSearchEnabled — the listing says "available
 * via ToolSearch", so ToolSearch has to actually be in the request. The async
 * auto-threshold check is not replicated (this path is synchronous); in
 * tst-auto below-threshold the listing can fire while ToolSearch is filtered
 * out, but that's a narrow case and the tools announced are directly callable
 * anyway.
 */
function toolsWaitForSearch(tools: Tools, model: string): boolean {
  return isToolSearchEnabledOptimistic() && modelSupportsToolReference(model) && isToolSearchToolAvailable(tools)
}

/**
 * Diff the current filtered agent pool against what's already been announced
 * in this conversation (reconstructed from prior agent_listing_delta
 * attachments). Returns [] if nothing changed.
 *
 * The agent list was embedded in AgentTool's description, causing ~10.2% of
 * fleet cache_creation: MCP async connect, /reload-plugins, or
 * permission-mode change → description changes → full tool-schema cache bust.
 * Moving the list here keeps the tool description static.
 *
 * Exported for compact.ts — re-announces the full set after compaction eats
 * prior deltas.
 */
export function getAgentListingDeltaAttachment(
  toolUseContext: ToolUseContext,
  messages: Message[] | undefined,
): Attachment[] {
  // Skip if AgentTool isn't in the pool — the listing would be unactionable.
  if (
    !toolUseContext.options.tools.some(t => toolMatchesName(t, AGENT_TOOL_NAME))
  ) {
    return []
  }

  const { activeAgents, allowedAgentTypes } =
    toolUseContext.options.agentDefinitions

  // Mirror AgentTool.prompt()'s filtering: MCP requirements → deny rules →
  // allowedAgentTypes restriction. Keep this in sync with AgentTool.tsx.
  const mcpServers = new Set<string>()
  for (const tool of toolUseContext.options.tools) {
    const info = mcpInfoFromString(tool.name)
    if (info) mcpServers.add(info.serverName)
  }
  const permissionContext = toolUseContext.getAppState().toolPermissionContext
  let filtered = filterDeniedAgents(
    filterAgentsByMcpRequirements(activeAgents, [...mcpServers]),
    permissionContext,
    AGENT_TOOL_NAME,
  )
  if (allowedAgentTypes) {
    filtered = filtered.filter(a => allowedAgentTypes.includes(a.agentType))
  }

  // Reconstruct announced set from prior deltas in the transcript.
  const announced = new Set<string>()
  for (const msg of messages ?? []) {
    if (msg.type !== 'attachment') continue
    if (msg.attachment.type !== 'agent_listing_delta') continue
    for (const t of msg.attachment.addedTypes) announced.add(t)
    for (const t of msg.attachment.removedTypes) announced.delete(t)
  }

  const currentTypes = new Set(filtered.map(a => a.agentType))
  const added = filtered.filter(a => !announced.has(a.agentType))
  const removed: string[] = []
  for (const t of announced) {
    if (!currentTypes.has(t)) removed.push(t)
  }

  if (added.length === 0 && removed.length === 0) return []

  // Sort for deterministic output — agent load order is nondeterministic
  // (plugin load races, MCP async connect).
  added.sort((a, b) => a.agentType.localeCompare(b.agentType))
  removed.sort()

  return [
    {
      type: 'agent_listing_delta',
      addedTypes: added.map(a => a.agentType),
      addedLines: added.map(formatAgentLine),
      removedTypes: removed,
      isInitial: announced.size === 0,
    },
  ]
}

/**
 * The mark of what the main thread is told once (`outlivesClip`). A sub-agent
 * is told behind its first result: marked, each one would have a text beside a
 * tool_result, which is to stay rare (mergeUserContentBlocks).
 */
const toldOnce = (subagent: boolean | undefined): { outlivesClip?: true } => (subagent ? {} : { outlivesClip: true })

/**
 * Exported for compact.ts / reactiveCompact.ts, which give in `usedIn` the
 * history they summarize: the servers it was using are announced again.
 */
export function getMcpInstructionsDeltaAttachment(
  mcpClients: MCPServerConnection[],
  tools: Tools,
  model: string,
  messages: Message[] | undefined,
  options: { subagent?: boolean; usedIn?: readonly Message[] } = {},
): Attachment[] {
  // In tst-auto the tools may all be in the prompt, with no load to wait for.
  const onFirstUse = toolsWaitForSearch(tools, model) && getToolSearchMode() === 'tst'
  const delta = getMcpInstructionsDelta(
    mcpClients,
    messages ?? [],
    [],
    onFirstUse
      ? serversInUse(tools, options.usedIn ?? messages ?? [])
      : options.subagent
        ? serversReachableThrough(tools)
        : undefined,
  )
  if (!delta) return []
  return [{ type: 'mcp_instructions_delta', ...delta, ...toldOnce(options.subagent) }]
}

/** A command the user ran, as processSlashCommand.tsx writes it to the history. */
const COMMAND_RUN_RE = /<command-name>\/?([^<]+)<\/command-name>/

/**
 * The MCP servers a thread is using, where tools wait for ToolSearch: one with
 * a tool in the prompt from the start (`alwaysLoad`), whose tool was loaded or
 * called, whose resource was read or mentioned, or whose prompt or skill was
 * run. Until then a server's name and tools are in the listing, and up to 2,048
 * characters of how to use them help nobody: 33 of the 49 servers in two weeks
 * of sessions were never used. The instructions come on the request after the
 * load, next to the tool's schema. A server with no tool in the pool counts from
 * the start when its resources can be read, as in {@link serversReachableThrough}.
 */
function serversInUse(tools: Tools, messages: readonly Message[]): (server: ConnectedMCPServer) => boolean {
  const used = extractDiscoveredToolNames(messages as Message[])
  const inUse = new Set<unknown>()
  const commandsRun = new Set<string>()
  for (const message of messages) {
    if (message.type === 'attachment') {
      const { attachment } = message
      if (attachment.type === 'mcp_resource') inUse.add(attachment.server)
      // The use that brought these may be behind an earlier compaction.
      if (attachment.type === 'mcp_instructions_delta') for (const name of attachment.addedNames) inUse.add(name)
    }
    if (message.type === 'user' && typeof message.message.content === 'string') {
      const command = COMMAND_RUN_RE.exec(message.message.content)?.[1]
      if (command) commandsRun.add(command)
    }
    if (message.type !== 'assistant') continue
    for (const block of message.message.content) {
      if (block.type !== 'tool_use') continue
      used.add(block.name)
      const input = block.input as { server?: unknown; skill?: unknown } | undefined
      if (MCP_RESOURCE_TOOL_NAMES.has(block.name)) inUse.add(input?.server)
      if (block.name === SKILL_TOOL_NAME && typeof input?.skill === 'string') commandsRun.add(input.skill.replace(/^\//, ''))
    }
  }
  const withTools = new Set<string>()
  for (const tool of tools) {
    if (!tool.mcpInfo) continue
    withTools.add(tool.mcpInfo.serverName)
    if (!isDeferredTool(tool) || used.has(tool.name)) inUse.add(tool.mcpInfo.serverName)
  }
  const reachable = serversReachableThrough(tools)
  return server =>
    inUse.has(server.name) ||
    [...commandsRun].some(name => commandBelongsToServer({ name }, server.name)) ||
    (!withTools.has(server.name) && reachable(server))
}

/** The resource tools a pool reaches a resources-only server through (tools.ts). */
const MCP_RESOURCE_TOOL_NAMES = new Set([LIST_MCP_RESOURCES_TOOL_NAME, 'ReadMcpResourceTool'])

/**
 * The MCP servers a sub-agent's tool pool can use: one that has a tool in it,
 * loaded or deferred (ToolSearch reaches those), or one offering resources
 * when the pool holds the resource tools. A sub-agent got every connected
 * server's instructions whatever its pool: Explore, with no MCP tool at all,
 * took 170k (Linux) and 172k (Mac) chars of them in the 12-13..18 census.
 * Where tools do not wait for ToolSearch the main thread is not filtered — its
 * tools arrive after the servers connect, a deny rule may hide them, and a
 * resources-only server has none.
 */
function serversReachableThrough(tools: Tools): (server: ConnectedMCPServer) => boolean {
  const withTools = new Set<string>()
  let resourceTools = false
  for (const tool of tools) {
    if (tool.mcpInfo) withTools.add(tool.mcpInfo.serverName)
    if (MCP_RESOURCE_TOOL_NAMES.has(tool.name)) resourceTools = true
  }
  return server => withTools.has(server.name) || (resourceTools && Boolean(server.capabilities?.resources))
}

/**
 * CLAUDE.md delta attachment — emits only the current CLAUDE.md body
 * if it changed since the last turn, or nothing on a no-op.
 * See src/memory/instructions/claudeMdDelta.ts for the diff logic.
 *
 * The body is the one on disk now (`loadClaudeMd`), not the one
 * `getUserContext()` memoized when the session started: /cd, /memory, a
 * worktree and a restore clear the file cache and nothing cleared that memo,
 * so a session that moved kept the old directory's instructions until a
 * compaction.
 *
 * `omitMemoryIndexes` (a slim sub-agent, see AgentDefinition) announces the
 * family WITHOUT the auto-memory index files. `getMemoryFiles()` is
 * memoized, so either reading is a string join per turn.
 */
const notMemoryIndex = (type: MemoryType): boolean =>
  !isMemoryFileType(type)

export async function getClaudeMdDeltaAttachment(
  messages: Message[] | undefined,
  options: { omitMemoryIndexes?: boolean; subagent?: boolean } = {},
): Promise<Attachment[]> {
  const blocks =
    (await loadClaudeMdBlocks(options.omitMemoryIndexes ? notMemoryIndex : undefined)) ?? []
  const current = joinClaudeMdBlocks(blocks)
  if (!options.omitMemoryIndexes) updateClassifierCopy(current, blocks)
  const delta = getClaudeMdDelta(
    current,
    (messages ?? []) as Parameters<typeof getClaudeMdDelta>[1],
    blocks,
    inMainCheckout,
  )
  if (!delta) return []
  return [{ type: 'claude_md_delta', ...delta, ...toldOnce(options.subagent) }]
}

/**
 * Gives the auto-mode classifier the family in force, whatever each thread was
 * told, unless its copy differs only in the checkout the files are in: the copy
 * stands in front of the transcript the classifier caches, and new paths alone
 * wrote all of that again.
 */
function updateClassifierCopy(current: string, blocks: readonly ClaudeMdBlock[]): void {
  const byPlace = joinClaudeMdBlocks(
    blocks.map(block => ({ ...block, text: block.text.replace(block.path, () => inMainCheckout(block.path)) })),
  )
  if (byPlace !== getCachedClaudeMdByPlace()) setCachedClaudeMdContent(current || null, byPlace)
}

/** Exported for tests: pure, so it needs no module mock. */
export function toMemoryIndexSummary(file: MemoryFileInfo): MemoryIndexSummary {
  const entryCount = countIndexEntries(file.content)
  // parsing.ts counts the index before the caps cut it, derived lines
  // included; an index loaded before it did keeps the body on disk in
  // rawContent. When neither is there, nothing was cut.
  const totalEntryCount =
    file.totalEntryCount ?? (file.rawContent ? countIndexEntries(file.rawContent) : entryCount)
  return {
    path: file.path,
    displayPath: getDisplayPath(file.path),
    // isMemoryIndex let only an index through
    kind: scopeOfMemoryType(file.type) ?? 'private',
    entryCount,
    totalEntryCount: Math.max(entryCount, totalEntryCount),
    ...(file.shortenedEntryCount ? { shortenedEntryCount: file.shortenedEntryCount } : {}),
  }
}

const memoryIndexSignature = (
  indexes: readonly MemoryIndexSummary[],
): string =>
  indexes
    .map(i => `${i.path}:${i.entryCount}/${i.totalEntryCount}/${i.shortenedEntryCount ?? 0}`)
    .join('|')

/**
 * Memory-index attachment — the one visible trace of the two MEMORY.md
 * indexes entering context.
 *
 * Their CONTENT ships inside `claude_md_delta` (above), which renders null
 * because it carries the whole CLAUDE.md family and no single line could name
 * it. This attachment carries no content at all — `normalizeAttachmentForAPI`
 * returns [] — so it costs nothing on the wire and exists purely so the user
 * sees the indexes load, the way `nested_memory_batch` shows loaded rules.
 *
 * Re-emits only when the signature changes (paths, entry counts, truncation),
 * so an unchanged turn announces nothing. Compaction drops the prior
 * attachment along with the rest of the history, which re-announces the
 * indexes exactly on the turn they are re-injected.
 */
export async function getMemoryIndexAttachment(
  messages: Message[] | undefined,
): Promise<Attachment[]> {
  const indexes = (await getMemoryFiles())
    .filter(isMemoryIndex)
    .map(toMemoryIndexSummary)
  if (indexes.length === 0) return []

  let lastSignature: string | null = null
  for (const msg of messages ?? []) {
    if (msg.type !== 'attachment') continue
    if (msg.attachment.type !== 'memory_index') continue
    lastSignature = memoryIndexSignature(msg.attachment.indexes)
  }
  if (lastSignature === memoryIndexSignature(indexes)) return []

  return [{ type: 'memory_index', indexes }]
}

/**
 * gitStatus delta attachment — emits the snapshot on the turn that has no
 * prior git_status_delta attachment, and again once the session re-roots
 * (/cd clears the snapshot's memo). See src/vcs/git/gitStatusDelta.ts for
 * rationale (snapshot is immutable by design per getGitStatus in
 * src/agent/context.ts).
 */
export async function getGitStatusDeltaAttachment(
  messages: Message[] | undefined,
): Promise<Attachment[]> {
  const systemContext = await getSystemContext()
  const delta = getGitStatusDelta(
    systemContext.gitStatus,
    (messages ?? []) as Parameters<typeof getGitStatusDelta>[1],
    getOriginalCwd(),
  )
  if (!delta) return []
  return [{ type: 'git_status_delta', ...delta }]
}

/**
 * The environment the model should now work in, when it moved since the
 * system prompt's frozen Environment section (or the last env_delta): a
 * worktree entered or left, a directory granted or removed. Main thread only
 * — a sub-agent renders its own prompt when it starts.
 */
export function getEnvDeltaAttachment(
  messages: Message[] | undefined,
  toolUseContext: ToolUseContext,
): Attachment[] {
  const delta = getEnvDelta(
    {
      cwd: getCwd(),
      isWorktree: getCurrentWorktreeSession() !== null,
      additionalDirectories: Array.from(
        toolUseContext.getAppState().toolPermissionContext.additionalWorkingDirectories.keys(),
      ),
    },
    getPromptEnv(),
    messages ?? [],
  )
  return delta ? [{ type: 'env_delta', ...delta }] : []
}

/**
 * The stack of pull requests the branch is in, when it is news. Read from what
 * the prompt's badge last fetched; see src/vcs/stack/stackDelta.ts.
 */
export async function getStackDeltaAttachment(
  messages: Message[] | undefined,
): Promise<Attachment[]> {
  const delta = getStackDelta(
    getKnownStack(await getBranch()),
    (messages ?? []) as Parameters<typeof getStackDelta>[1],
  )
  return delta ? [{ type: 'stack_delta', ...delta }] : []
}

export function getCriticalSystemReminderAttachment(
  toolUseContext: ToolUseContext,
): Attachment[] {
  const reminder = toolUseContext.criticalSystemReminder_EXPERIMENTAL
  if (!reminder) {
    return []
  }
  return [{ type: 'critical_system_reminder', content: reminder }]
}

export function getOutputStyleAttachment(): Attachment[] {
  const settings = getInitialSettings()
  const outputStyle = settings?.outputStyle || 'default'

  // Only show for non-default styles
  if (outputStyle === 'default') {
    return []
  }

  return [
    {
      type: 'output_style',
      style: outputStyle,
    },
  ]
}

export function getTeamContextAttachment(messages: Message[]): Attachment[] {
  const teamName = getTeamName()
  const agentId = getAgentId()
  const agentName = getAgentName()

  // Only inject for teammates (not team lead or non-team sessions)
  if (!teamName || !agentId) {
    return []
  }

  // Only inject on first turn - check if there are no assistant messages yet
  const hasAssistantMessage = messages.some(m => m.type === 'assistant')
  if (hasAssistantMessage) {
    return []
  }

  const configDir = getClaudinConfigHomeDir()
  const teamConfigPath = `${configDir}/teams/${teamName}/config.json`
  const taskListPath = `${configDir}/tasks/${teamName}/`

  return [
    {
      type: 'team_context',
      agentId,
      agentName: agentName || agentId,
      teamName,
      teamConfigPath,
      taskListPath,
    },
  ]
}

export function getTokenUsageAttachment(
  messages: Message[],
  model: string,
): Attachment[] {
  if (!isEnvTruthy(process.env.CLAUDIN_ENABLE_TOKEN_USAGE_ATTACHMENT)) {
    return []
  }

  const contextWindow = getEffectiveContextWindowSize(model)
  const usedTokens = tokenCountFromLastAPIResponse(messages)

  return [
    {
      type: 'token_usage',
      used: usedTokens,
      total: contextWindow,
      remaining: contextWindow - usedTokens,
    },
  ]
}

export function getOutputTokenUsageAttachment(): Attachment[] {
  if (feature('TOKEN_BUDGET')) {
    const budget = getCurrentTurnTokenBudget()
    if (budget === null || budget <= 0) {
      return []
    }
    return [
      {
        type: 'output_token_usage',
        turn: getTurnOutputTokens(),
        session: getTotalOutputTokens(),
        budget,
      },
    ]
  }
  return []
}

export function getMaxBudgetUsdAttachment(maxBudgetUsd?: number): Attachment[] {
  if (maxBudgetUsd === undefined) {
    return []
  }

  // What this process spent — the figure --max-budget-usd compares, not the
  // session total a resume restored (Claude Code's reminder reports the same).
  const usedCost = getCostSinceRestoreUSD()
  const remainingBudget = maxBudgetUsd - usedCost

  return [
    {
      type: 'budget_usd',
      used: usedCost,
      total: maxBudgetUsd,
      remaining: remainingBudget,
    },
  ]
}
