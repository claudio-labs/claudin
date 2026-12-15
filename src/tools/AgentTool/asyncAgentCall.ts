// The background branch of AgentTool.call(): registers the agent, starts its lifecycle and returns async_launched (moved from AgentTool.tsx).
import { toolMatchesName } from 'src/tools/Tool.js';
import type { ToolUseContext } from 'src/tools/Tool.js';
import { getSdkAgentProgressSummariesEnabled } from 'src/platform/bootstrap/state.js';
import { registerAsyncAgent } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js';
import { asAgentId } from 'src/shared/types/ids.js';
import { runWithAgentContext } from 'src/agent/coordinator/agentContext.js';
import { getTaskOutputPath } from 'src/agent/tasks/diskOutput.js';
import { getParentSessionId } from 'src/agent/coordinator/teammate.js';
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js';
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js';
import { runAsyncAgentLifecycle } from 'src/tools/AgentTool/agentToolUtils.js';
import { registerAgentName } from 'src/tools/AgentTool/agentName.js';
import { isForkSubagentEnabled } from 'src/tools/AgentTool/forkSubagent.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';
import { isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js';
import { runAgent } from 'src/tools/AgentTool/runAgent.js';
import type { AgentToolInput } from 'src/tools/AgentTool/agentInputSchema.js';
import type { prepareAgentRun, resolveAgentRunMode } from 'src/tools/AgentTool/agentRunPrep.js';

type AgentRunMode = ReturnType<typeof resolveAgentRunMode>;
type AgentRun = Awaited<ReturnType<typeof prepareAgentRun>>;

type AsyncAgentCallDeps = {
  earlyAgentId: AgentRun['earlyAgentId'];
  description: string;
  prompt: string;
  selectedAgent: AgentDefinition;
  rootSetAppState: ToolUseContext['setAppState'];
  toolUseContext: ToolUseContext;
  name: AgentToolInput['name'];
  wrapWithCwd: AgentRun['wrapWithCwd'];
  runAgentParams: AgentRun['runAgentParams'];
  metadata: AgentRunMode['metadata'];
  isCoordinator: boolean;
  cleanupWorktreeIfNeeded: AgentRun['cleanupWorktreeIfNeeded'];
};

export function launchAsyncAgentCall({
  earlyAgentId,
  description,
  prompt,
  selectedAgent,
  rootSetAppState,
  toolUseContext,
  name,
  wrapWithCwd,
  runAgentParams,
  metadata,
  isCoordinator,
  cleanupWorktreeIfNeeded
}: AsyncAgentCallDeps) {
  const asyncAgentId = earlyAgentId;
  const agentBackgroundTask = registerAsyncAgent({
    agentId: asyncAgentId,
    description,
    prompt,
    selectedAgent,
    setAppState: rootSetAppState,
    // Don't link to parent's abort controller -- background agents should
    // survive when the user presses ESC to cancel the main thread.
    // They are killed explicitly via chat:killAgents.
    toolUseId: toolUseContext.toolUseId,
    // Footer-panel nesting: undefined on the main thread, the spawning
    // agent's id when an agent spawns another agent.
    parentAgentId: toolUseContext.agentId
  });

  // Post-registerAsyncAgent so a failed spawn leaves no stale entry.
  if (name) registerAgentName(rootSetAppState, name, asyncAgentId);

  // Wrap async agent execution in agent context for analytics attribution
  const asyncAgentContext = {
    agentId: asyncAgentId,
    // For subagents from teammates: use team lead's session
    // For subagents from main REPL: undefined (no parent session)
    parentSessionId: getParentSessionId(),
    agentType: 'subagent' as const,
    subagentName: selectedAgent.agentType,
    isBuiltIn: isBuiltInAgent(selectedAgent)
  };

  void runWithAgentContext(asyncAgentContext, () => wrapWithCwd(() => runAsyncAgentLifecycle({
    taskId: agentBackgroundTask.agentId,
    abortController: agentBackgroundTask.abortController!,
    makeStream: onCacheSafeParams => runAgent({
      ...runAgentParams,
      override: {
        ...runAgentParams.override,
        agentId: asAgentId(agentBackgroundTask.agentId),
        abortController: agentBackgroundTask.abortController!
      },
      onCacheSafeParams
    }),
    metadata,
    description,
    toolUseContext,
    rootSetAppState,
    agentIdForCleanup: asyncAgentId,
    enableSummarization: isCoordinator || isForkSubagentEnabled() || getSdkAgentProgressSummariesEnabled(),
    getWorktreeResult: cleanupWorktreeIfNeeded
  })));
  const canReadOutputFile = toolUseContext.options.tools.some(t => toolMatchesName(t, FILE_READ_TOOL_NAME) || toolMatchesName(t, BASH_TOOL_NAME));
  return {
    data: {
      isAsync: true as const,
      status: 'async_launched' as const,
      agentId: agentBackgroundTask.agentId,
      description: description,
      prompt: prompt,
      outputFile: getTaskOutputPath(agentBackgroundTask.agentId),
      canReadOutputFile
    }
  };
}
