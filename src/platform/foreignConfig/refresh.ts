/**
 * Re-reading other agents' project config after the `harness` setting
 * changes: at startup, where the picker runs after the commands and agents
 * have already loaded, and in the middle of a session (`/harness`, or an edit
 * of the settings file).
 *
 * Everything that holds what an agent's directories contributed is cleared:
 * skills and commands (the nested ones found on a file touch too), agent
 * definitions, the instruction files and rules, the user context that renders
 * them, the SkillTool listing and the hooks snapshot that
 * `.claude/settings.json` feeds.
 */
import type { SetAppState } from 'src/agent/Task.js'
import { getUserContext } from 'src/agent/context.js'
import { clearCommandsCache, getCommands, type Command } from 'src/commands/commands.js'
import { clearMemoryFileCaches } from 'src/memory/instructions/claudemd.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { updateHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { clearDynamicSkills } from 'src/skills/loadSkillsDir.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
import {
  type AgentDefinition,
  type AgentDefinitionsResult,
  clearAgentDefinitionsCache,
  getActiveAgentsFromList,
  getAgentDefinitionsWithOverrides,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import { clearPromptCache } from 'src/tools/SkillTool/prompt.js'

export function clearForeignAgentCaches(): void {
  // Skills included: clearing the commands clears the skills under them.
  clearCommandsCache()
  clearDynamicSkills()
  clearAgentDefinitionsCache()
  clearMemoryFileCaches()
  getUserContext.cache.clear?.()
  clearPromptCache()
  updateHooksConfigSnapshot()
}

/** The agents found on disk with the session's `--agents` ones added, as at startup. */
function withCliAgents(
  result: AgentDefinitionsResult,
  cliAgents: readonly AgentDefinition[],
): AgentDefinitionsResult {
  const allAgents = [...result.allAgents, ...cliAgents]
  return { ...result, allAgents, activeAgents: getActiveAgentsFromList(allAgents) }
}

/** The commands and agents to start the REPL with, read again. */
export async function reloadStartupSurfaces(
  cwd: string,
  cliAgents: readonly AgentDefinition[],
): Promise<{ commands: Command[]; agentDefinitions: AgentDefinitionsResult }> {
  clearForeignAgentCaches()
  const [commands, result] = await Promise.all([
    getCommands(cwd),
    getAgentDefinitionsWithOverrides(cwd),
  ])
  return { commands, agentDefinitions: withCliAgents(result, cliAgents) }
}

/**
 * Applies a new `harness` to the running session: the REPL reloads its
 * commands on the skills signal, the watcher follows the new directories, and
 * the agent definitions are swapped in place.
 */
export async function refreshForeignAgents(setAppState: SetAppState): Promise<void> {
  clearForeignAgentCaches()
  skillChangeDetector.reloadSkillsNow()
  await skillChangeDetector.rewatch()
  const result = await getAgentDefinitionsWithOverrides(getOriginalCwd())
  setAppState(prev => ({
    ...prev,
    agentDefinitions: withCliAgents(
      result,
      prev.agentDefinitions.allAgents.filter(agent => agent.source === 'flagSettings'),
    ),
  }))
}
