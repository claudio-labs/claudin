/**
 * One server's update to AppState's mcp slice, as a plain function: the
 * connection hook (useManageMCPConnections.ts) batches these, and the TTL
 * refresh (listTtlRefresh.ts) applies them outside React.
 */
import omit from 'lodash-es/omit.js'
import reject from 'lodash-es/reject.js'
import type { Command } from 'src/commands/commands.js'
import type {
  MCPServerConnection,
  ServerResource,
  ScopedMcpServerConfig,
} from 'src/mcp/types.js'
import { getMcpPrefix } from 'src/mcp/mcpStringUtils.js'
import {
  commandBelongsToServer,
  excludeCommandsByServer,
  excludeResourcesByServer,
  excludeToolsByServer,
} from 'src/mcp/serverLookup.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import type { Tool } from 'src/tools/Tool.js'
import { createHash } from 'crypto'
import { jsonStringify } from 'src/platform/slowOperations.js'

/**
 * Resolve the new mcp.tools array for one server update, keeping the pool
 * byte-stable for the prompt cache wherever possible. The tools array is
 * serialized into every request's cached prefix, so gratuitous churn here
 * is a full cache invalidation:
 *
 * - POSITIONAL replacement: tools the server already had in the pool keep
 *   their original indices (the VALUE is the fresh tool object, so calls
 *   route to the reconnected client); only genuinely new tools are
 *   appended; tools the server no longer announces are dropped. A
 *   reconnect with an identical tool set therefore serializes to
 *   byte-identical schemas in identical order — zero cache impact.
 *   (The old `reject(prefix) + append` moved the server's block to the
 *   END of the pool on every update — a reorder break even when nothing
 *   actually changed.)
 *
 * - KEEP schemas on 'failed': a crash/network drop is transitory; removing
 *   the tools (and re-adding them on reconnect) paid two full breaks per
 *   blip. The stale entries stay in the pool — a call against the dead
 *   client fails per-call and surfaces to the model as an is_error
 *   tool_result. 'disabled' is an explicit user action, so removal there
 *   is intentional and keeps its break.
 */
export function resolveUpdatedTools(
  current: Tool[],
  clientType: MCPServerConnection['type'],
  prefix: string,
  rawTools: Tool[] | undefined,
): Tool[] {
  // Explicit disable clears; transitory failure preserves; otherwise an
  // undefined payload means "no tool information in this update".
  const tools =
    clientType === 'disabled' ? (rawTools ?? []) : rawTools
  if (tools === undefined) return current

  const nextByName = new Map<string, Tool>()
  for (const t of tools) {
    if (t.name !== undefined) nextByName.set(t.name, t)
  }

  const out: Tool[] = []
  const consumed = new Set<string>()
  for (const t of current) {
    if (!t.name?.startsWith(prefix)) {
      out.push(t)
      continue
    }
    const replacement = nextByName.get(t.name)
    if (replacement) {
      out.push(replacement)
      consumed.add(t.name)
    }
    // else: the server no longer announces this tool — drop it.
  }
  for (const t of tools) {
    if (t.name === undefined || !consumed.has(t.name)) out.push(t)
  }
  return out
}

/** An MCP skill (`<server>:<skill>`, loadedFrom 'mcp'), as against an MCP prompt. */
function isMcpSkill(command: Command): boolean {
  return command.type === 'prompt' && command.loadedFrom === 'mcp'
}

/** One server's new state, with the lists that changed; an undefined list is kept as it is. */
export type McpServerUpdate = MCPServerConnection & {
  tools?: Tool[]
  commands?: Command[]
  resources?: ServerResource[]
}

/**
 * AppState's mcp slice with `update` applied. When tools, commands, or
 * resources are undefined, the existing values are preserved. When type is
 * 'disabled', tools/commands/resources are cleared; 'failed' clears
 * prompts/resources but KEEPS tools (prompt-cache stability — see
 * resolveUpdatedTools) and MCP skills.
 */
export function applyServerUpdate(
  mcp: AppState['mcp'],
  update: McpServerUpdate,
): AppState['mcp'] {
  const {
    tools: rawTools,
    commands: rawCmds,
    resources: rawRes,
    ...client
  } = update
  const commands =
    client.type === 'disabled' || client.type === 'failed'
      ? (rawCmds ?? [])
      : rawCmds
  const resources =
    client.type === 'disabled' || client.type === 'failed'
      ? (rawRes ?? [])
      : rawRes

  const prefix = getMcpPrefix(client.name)
  const existingClientIndex = mcp.clients.findIndex(
    c => c.name === client.name,
  )

  const updatedClients =
    existingClientIndex === -1
      ? [...mcp.clients, client]
      : mcp.clients.map(c => (c.name === client.name ? client : c))

  // Positional, failure-tolerant tool-pool update — see
  // resolveUpdatedTools for the prompt-cache rationale.
  const updatedTools = resolveUpdatedTools(
    mcp.tools,
    client.type,
    prefix,
    rawTools,
  )

  // A failed server keeps its skills, as it does while pending: they stay
  // listed, and invoking one while the server is down says it is not
  // connected. Its prompts go.
  const keptOnFailure = (c: Command) =>
    client.type === 'failed' &&
    isMcpSkill(c) &&
    !commands?.some(fresh => fresh.name === c.name)
  const updatedCommands =
    commands === undefined
      ? mcp.commands
      : [
          ...reject(
            mcp.commands,
            c => commandBelongsToServer(c, client.name) && !keptOnFailure(c),
          ),
          ...commands,
        ]

  const updatedResources =
    resources === undefined
      ? mcp.resources
      : {
          ...mcp.resources,
          ...(resources.length > 0
            ? { [client.name]: resources }
            : omit(mcp.resources, client.name)),
        }

  return {
    ...mcp,
    clients: updatedClients,
    tools: updatedTools,
    commands: updatedCommands,
    resources: updatedResources,
  }
}

/**
 * Stable hash of an MCP server config for change detection on /reload-plugins.
 * Excludes `scope` (provenance, not content — moving a server from .mcp.json
 * to settings.json shouldn't reconnect it). Keys sorted so `{a:1,b:2}` and
 * `{b:2,a:1}` hash the same.
 */
export function hashMcpConfig(config: ScopedMcpServerConfig): string {
  const { scope: _scope, ...rest } = config
  const stable = jsonStringify(rest, (_k, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>
      const sorted: Record<string, unknown> = {}
      for (const k of Object.keys(obj).sort()) sorted[k] = obj[k]
      return sorted
    }
    return v
  })
  return createHash('sha256').update(stable).digest('hex').slice(0, 16)
}

/**
 * Remove stale MCP clients and their tools/commands/resources. A client is
 * stale if:
 *   - scope 'dynamic' and name no longer in configs (plugin disabled), or
 *   - config hash changed (args/url/env edited in .mcp.json) — any scope
 *
 * The removal case is scoped to 'dynamic' so /reload-plugins can't
 * accidentally disconnect a user-configured server that's just temporarily
 * absent from the in-memory config (e.g. during a partial reload). The
 * config-changed case applies to all scopes — if the config actually changed
 * on disk, reconnecting is what you want.
 *
 * Returns the stale clients so the caller can disconnect them (clearServerCache).
 */
export function excludeStalePluginClients(
  mcp: McpPool,
  configs: Record<string, ScopedMcpServerConfig>,
): McpPool & { stale: MCPServerConnection[] } {
  return excludeClients(mcp, c => {
    const fresh = configs[c.name]
    if (!fresh) return c.config.scope === 'dynamic'
    return hashMcpConfig(c.config) !== hashMcpConfig(fresh)
  })
}

/**
 * A claude.ai connector listed by another account than the one in use. With no
 * account in use (another provider is active) none is: the connectors already
 * loaded go on with the login that listed them.
 */
export function isConnectorOfAnotherAccount(config: ScopedMcpServerConfig, account: string | undefined): boolean {
  return (
    config.type === 'claudeai-proxy' &&
    config.profileId !== undefined &&
    account !== undefined &&
    config.profileId !== account
  )
}

type McpPool = {
  clients: MCPServerConnection[]
  tools: Tool[]
  commands: Command[]
  resources: Record<string, ServerResource[]>
}

/** Remove the clients `isStale` picks, with their tools/commands/resources, and return them so the caller can disconnect them. */
export function excludeClients(
  mcp: McpPool,
  isStale: (client: MCPServerConnection) => boolean,
): McpPool & { stale: MCPServerConnection[] } {
  const stale = mcp.clients.filter(isStale)
  if (stale.length === 0) {
    return { ...mcp, stale: [] }
  }

  let { tools, commands, resources } = mcp
  for (const s of stale) {
    tools = excludeToolsByServer(tools, s.name)
    commands = excludeCommandsByServer(commands, s.name)
    resources = excludeResourcesByServer(resources, s.name)
  }
  const staleNames = new Set(stale.map(c => c.name))

  return {
    clients: mcp.clients.filter(c => !staleNames.has(c.name)),
    tools,
    commands,
    resources,
    stale,
  }
}
