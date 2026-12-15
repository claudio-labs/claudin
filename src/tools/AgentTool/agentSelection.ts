// Which agent AgentTool.call() runs: fork routing, the allow/deny and required-MCP-server checks, and their errors (moved from AgentTool.tsx).
import type { AssistantMessage } from 'src/shared/types/message.js';
import type { AppState } from 'src/terminal/state/AppState.js';
import type { ToolUseContext } from 'src/tools/Tool.js';
import { isInProcessTeammate } from 'src/agent/coordinator/teammateContext.js';
import { filterDeniedAgents, getDenyRuleForAgent } from 'src/permissions/permissions.js';
import { sleep } from 'src/shared/sleep.js';
import { tokenCountWithEstimation } from 'src/agent/context/tokens.js';
import { GENERAL_PURPOSE_AGENT } from 'src/tools/AgentTool/built-in/generalPurposeAgent.js';
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js';
import { FORK_AGENT, isForkSubagentEnabled, isInForkChild } from 'src/tools/AgentTool/forkSubagent.js';
import { forkGateVerdict } from 'src/tools/AgentTool/forkGate.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';
import { hasRequiredMcpServers } from 'src/tools/AgentTool/loadAgentsDir.js';
import { applyReadOnly } from 'src/tools/AgentTool/readOnlyAgent.js';
import { withRequestedEffort } from 'src/tools/AgentTool/subagentThinking.js';
import type { AgentToolInput } from 'src/tools/AgentTool/agentInputSchema.js';

type SelectAgentDeps = {
  subagent_type: AgentToolInput['subagent_type'];
  prompt: string;
  readOnly: AgentToolInput['readOnly'];
  requestedEffort: AgentToolInput['effort'];
  teamName: string | undefined;
  toolUseContext: ToolUseContext;
  assistantMessage: AssistantMessage;
  appState: AppState;
};

export async function selectAgentForCall({
  subagent_type,
  prompt,
  readOnly,
  requestedEffort,
  teamName,
  toolUseContext,
  assistantMessage,
  appState
}: SelectAgentDeps) {
  // Fork subagent experiment routing:
  // - subagent_type set: use it (explicit wins)
  // - subagent_type omitted, gate on: fork path (undefined)
  // - subagent_type omitted, gate off: default code
  // Fork requires the parent's assistantMessage to clone tool_use blocks
  // (see buildForkedMessages). Programmatic callers (SDK) may omit it; in
  // that case FORK_AGENT.getSystemPrompt returns "" and the child would
  // run with an empty system prompt. Demote to general-purpose so the
  // child boots with a real prompt instead of a silent no-op.
  const forkGateOn = isForkSubagentEnabled() && assistantMessage !== undefined;
  const effectiveType = subagent_type ?? (forkGateOn ? undefined : GENERAL_PURPOSE_AGENT.agentType);
  const isForkPath = effectiveType === undefined;
  let selectedAgent: AgentDefinition;
  if (isForkPath) {
    // Recursive fork guard: fork children keep the Agent tool in their
    // pool for cache-identical tool defs, so reject fork attempts at call
    // time. Primary check is querySource (compaction-resistant — set on
    // context.options at spawn time, survives autocompact's message
    // rewrite). Message-scan fallback catches any path where querySource
    // wasn't threaded.
    if (toolUseContext.options.querySource === `agent:builtin:${FORK_AGENT.agentType}` || isInForkChild(toolUseContext.messages)) {
      throw new Error('Fork is not available inside a forked worker. Complete your task directly using your tools.');
    }
    // Size gate: a fork at a large parent context re-reads it on every
    // call. Refused once with the fresh-agent alternative; the identical
    // re-send forks (see forkGate.ts).
    const forkRefusal = forkGateVerdict(tokenCountWithEstimation(toolUseContext.messages), prompt);
    if (forkRefusal !== null) {
      throw new Error(forkRefusal);
    }
    selectedAgent = FORK_AGENT;
  } else {
    // Filter agents to exclude those denied via Agent(AgentName) syntax
    const allAgents = toolUseContext.options.agentDefinitions.activeAgents;
    const {
      allowedAgentTypes
    } = toolUseContext.options.agentDefinitions;
    const agents = filterDeniedAgents(
    // When allowedAgentTypes is set (from Agent(x,y) tool spec), restrict to those types
    allowedAgentTypes ? allAgents.filter(a => allowedAgentTypes.includes(a.agentType)) : allAgents, appState.toolPermissionContext, AGENT_TOOL_NAME);
    const found = agents.find(agent => agent.agentType === effectiveType);
    if (!found) {
      // Check if the agent exists but is denied by permission rules
      const agentExistsButDenied = allAgents.find(agent => agent.agentType === effectiveType);
      if (agentExistsButDenied) {
        const denyRule = getDenyRuleForAgent(appState.toolPermissionContext, AGENT_TOOL_NAME, effectiveType);
        // No rule names it, so the allowedAgentTypes restriction (this
        // agent's own `Agent(x, y)` tool spec) is what left it out.
        if (!denyRule && allowedAgentTypes) {
          throw new Error(`Agent type '${effectiveType}' is not in this agent's allowed agent types (${AGENT_TOOL_NAME}(${allowedAgentTypes.join(', ')})). Available agents: ${agents.map(a => a.agentType).join(', ')}`);
        }
        throw new Error(`Agent type '${effectiveType}' has been denied by permission rule '${AGENT_TOOL_NAME}(${effectiveType})' from ${denyRule?.source ?? 'settings'}.`);
      }
      throw new Error(`Agent type '${effectiveType}' not found. Available agents: ${agents.map(a => a.agentType).join(', ')}`);
    }
    selectedAgent = found;
  }
  // A read-only brief: Plan's omissions and denylist on top of whatever
  // agent was picked. No-op for a fork (see readOnlyAgent.ts).
  selectedAgent = applyReadOnly(selectedAgent, readOnly, isForkPath);
  selectedAgent = withRequestedEffort(selectedAgent, requestedEffort, isForkPath);

  // Same lifecycle constraint as the run_in_background guard in AgentTool.tsx's call(), but for
  // agent definitions that force background via `background: true`. Checked
  // here because selectedAgent is only now resolved.
  if (isInProcessTeammate() && teamName && selectedAgent.background === true) {
    throw new Error(`In-process teammates cannot spawn background agents. Agent '${selectedAgent.agentType}' has background: true in its definition.`);
  }

  // Capture for type narrowing — `let selectedAgent` prevents TS from
  // narrowing property types across the if-else assignment above.
  const requiredMcpServers = selectedAgent.requiredMcpServers;

  // Check if required MCP servers have tools available
  // A server that's connected but not authenticated won't have any tools
  if (requiredMcpServers?.length) {
    // If any required servers are still pending (connecting), wait for them
    // before checking tool availability. This avoids a race condition where
    // the agent is invoked before MCP servers finish connecting.
    const hasPendingRequiredServers = appState.mcp.clients.some(c => c.type === 'pending' && requiredMcpServers.some(pattern => c.name.toLowerCase().includes(pattern.toLowerCase())));
    let currentAppState = appState;
    if (hasPendingRequiredServers) {
      const MAX_WAIT_MS = 30_000;
      const POLL_INTERVAL_MS = 500;
      const deadline = Date.now() + MAX_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        currentAppState = toolUseContext.getAppState();

        // Early exit: if any required server has already failed, no point
        // waiting for other pending servers — the check will fail regardless.
        const hasFailedRequiredServer = currentAppState.mcp.clients.some(c => c.type === 'failed' && requiredMcpServers.some(pattern => c.name.toLowerCase().includes(pattern.toLowerCase())));
        if (hasFailedRequiredServer) break;
        const stillPending = currentAppState.mcp.clients.some(c => c.type === 'pending' && requiredMcpServers.some(pattern => c.name.toLowerCase().includes(pattern.toLowerCase())));
        if (!stillPending) break;
      }
    }

    // Get servers that actually have tools (meaning they're connected AND authenticated)
    const serversWithTools: string[] = [];
    for (const tool of currentAppState.mcp.tools) {
      if (tool.name?.startsWith('mcp__')) {
        // Extract server name from tool name (format: mcp__serverName__toolName)
        const parts = tool.name.split('__');
        const serverName = parts[1];
        if (serverName && !serversWithTools.includes(serverName)) {
          serversWithTools.push(serverName);
        }
      }
    }
    if (!hasRequiredMcpServers(selectedAgent, serversWithTools)) {
      const missing = requiredMcpServers.filter(pattern => !serversWithTools.some(server => server.toLowerCase().includes(pattern.toLowerCase())));
      throw new Error(`Agent '${selectedAgent.agentType}' requires MCP servers matching: ${missing.join(', ')}. ` + `MCP servers with tools: ${serversWithTools.length > 0 ? serversWithTools.join(', ') : 'none'}. ` + `Use /mcp to configure and authenticate the required MCP servers.`);
    }
  }
  return {
    selectedAgent,
    isForkPath
  };
}
