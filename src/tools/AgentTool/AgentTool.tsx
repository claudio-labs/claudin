import { feature } from 'bun:bundle';
import { buildTool, type ToolDef } from 'src/tools/Tool.js';
import { isCoordinatorMode } from 'src/agent/coordinator/coordinatorMode.js';
import { checkRemoteAgentEligibility, formatPreconditionError, getRemoteTaskSessionUrl, registerRemoteAgentTask } from 'src/agent/tasks/RemoteAgentTask/RemoteAgentTask.js';
import { isAgentSwarmsEnabled } from 'src/agent/coordinator/agentSwarmsEnabled.js';
import { isEnvTruthy } from 'src/shared/envUtils.js';
import { getAgentModel } from 'src/providers/model/agent.js';
import type { PermissionResult } from 'src/permissions/PermissionResult.js';
import { filterDeniedAgents } from 'src/permissions/permissions.js';
import { isTeammate } from 'src/agent/coordinator/teammate.js';
import { isInProcessTeammate } from 'src/agent/coordinator/teammateContext.js';
import { teleportToRemote } from 'src/platform/teleport/teleport.js';
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js';
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js';
import { spawnTeammate } from 'src/tools/AgentTool/spawnMultiAgent.js';
import { setAgentColor } from 'src/tools/AgentTool/agentColorManager.js';
import { AGENT_TOOL_NAME, LEGACY_AGENT_TOOL_NAME, ONE_SHOT_BUILTIN_AGENT_TYPES } from 'src/tools/AgentTool/constants.js';
import { agentNameProblem } from 'src/tools/AgentTool/agentName.js';
import { filterAgentsByMcpRequirements } from 'src/tools/AgentTool/loadAgentsDir.js';
import { getPrompt, isRunInBackgroundHidden } from 'src/tools/AgentTool/prompt.js';
import { renderGroupedAgentToolUse, renderToolResultMessage, renderToolUseErrorMessage, renderToolUseMessage, renderToolUseProgressMessage, renderToolUseRejectedMessage, renderToolUseTag, userFacingName, userFacingNameBackgroundColor } from 'src/tools/AgentTool/UI.js';
import { inputSchema, outputSchema, type AgentToolInput, type InputSchema, type Output, type OutputSchema } from 'src/tools/AgentTool/agentInputSchema.js';
import { selectAgentForCall } from 'src/tools/AgentTool/agentSelection.js';
import { buildAgentCallPrompt } from 'src/tools/AgentTool/agentCallPrompt.js';
import { prepareAgentRun, resolveAgentRunMode } from 'src/tools/AgentTool/agentRunPrep.js';
import { launchAsyncAgentCall } from 'src/tools/AgentTool/asyncAgentCall.js';
import { runSyncAgentCall } from 'src/tools/AgentTool/syncAgentCall.js';
export { inputSchema, outputSchema };


// Private type for teammate spawn results - excluded from exported schema for dead code elimination
// The 'teammate_spawned' status string is only included when ENABLE_AGENT_SWARMS is true
type TeammateSpawnedOutput = {
  status: 'teammate_spawned';
  prompt: string;
  teammate_id: string;
  agent_id: string;
  agent_type?: string;
  model?: string;
  name: string;
  color?: string;
  tmux_session_name: string;
  tmux_window_name: string;
  tmux_pane_id: string;
  team_name?: string;
  is_splitpane?: boolean;
  plan_mode_required?: boolean;
};

// Combined output type including both public and internal types
// Note: TeammateSpawnedOutput type is fine - TypeScript types are erased at compile time
// Private type for remote-launched results — excluded from exported schema
// like TeammateSpawnedOutput for dead code elimination purposes. Exported
// for UI.tsx to do proper discriminated-union narrowing instead of ad-hoc casts.
export type RemoteLaunchedOutput = {
  status: 'remote_launched';
  taskId: string;
  sessionUrl: string;
  description: string;
  prompt: string;
  outputFile: string;
};
type InternalOutput = Output | TeammateSpawnedOutput | RemoteLaunchedOutput;
import type { AgentToolProgress, ShellProgress } from 'src/shared/types/tools.js';
// AgentTool forwards both its own progress events and shell progress
// events from the sub-agent so the SDK receives tool_progress updates during bash/powershell runs.
export type Progress = AgentToolProgress | ShellProgress;
export const AgentTool = buildTool({
  async prompt({
    agents,
    tools,
    getToolPermissionContext,
    allowedAgentTypes
  }) {
    const toolPermissionContext = await getToolPermissionContext();

    // Get MCP servers that have tools available
    const mcpServersWithTools: string[] = [];
    for (const tool of tools) {
      if (tool.name?.startsWith('mcp__')) {
        const parts = tool.name.split('__');
        const serverName = parts[1];
        if (serverName && !mcpServersWithTools.includes(serverName)) {
          mcpServersWithTools.push(serverName);
        }
      }
    }

    // Filter agents: first by MCP requirements, then by permission rules
    const agentsWithMcpRequirementsMet = filterAgentsByMcpRequirements(agents, mcpServersWithTools);
    const filteredAgents = filterDeniedAgents(agentsWithMcpRequirementsMet, toolPermissionContext, AGENT_TOOL_NAME);

    // Use inline env check instead of coordinatorModule to avoid circular
    // dependency issues during test module loading.
    const isCoordinator = feature('COORDINATOR_MODE') ? isEnvTruthy(process.env.CLAUDIN_COORDINATOR_MODE) : false;
    return await getPrompt(filteredAgents, isCoordinator, allowedAgentTypes);
  },
  name: AGENT_TOOL_NAME,
  searchHint: 'delegate work to a subagent',
  aliases: [LEGACY_AGENT_TOOL_NAME],
  maxResultSizeChars: 100_000,
  clearableInputFields: ['prompt'],
  async description() {
    return 'Launch a new agent';
  },
  get inputSchema(): InputSchema {
    return inputSchema();
  },
  get outputSchema(): OutputSchema {
    return outputSchema();
  },
  async validateInput({
    name,
    team_name
  }, toolUseContext) {
    // A teammate's name belongs to the agent-team roster, which has its own rules.
    if (name === undefined || resolveTeamName({
      team_name
    }, toolUseContext.getAppState())) {
      return {
        result: true
      };
    }
    const problem = agentNameProblem(name);
    return problem ? {
      result: false,
      message: problem,
      errorCode: 9
    } : {
      result: true
    };
  },
  async call({
    prompt,
    subagent_type,
    description,
    model: modelParam,
    run_in_background: requestedBackground,
    readOnly,
    effort: requestedEffort,
    name,
    team_name,
    mode: spawnMode,
    isolation,
    cwd
  }: AgentToolInput, toolUseContext, canUseTool, assistantMessage, onProgress?) {
    const startTime = Date.now();
    const model = isCoordinatorMode() ? undefined : modelParam;
    // Where the schema withholds run_in_background (`-p`, background tasks
    // off), a value the model sends anyway is ignored: in -p nothing drains a
    // background child, so honoring it would orphan the agent.
    const run_in_background = isRunInBackgroundHidden() ? undefined : requestedBackground;

    // Get app state for permission mode and agent filtering
    const appState = toolUseContext.getAppState();
    const permissionMode = appState.toolPermissionContext.mode;
    // In-process teammates get a no-op setAppState; setAppStateForTasks
    // reaches the root store so task registration/progress/kill stay visible.
    const rootSetAppState = toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState;

    // Check if user is trying to use agent teams without access
    if (team_name && !isAgentSwarmsEnabled()) {
      throw new Error('Agent Teams is not yet available on your plan.');
    }

    // Teammates (in-process or tmux) passing `name` would trigger spawnTeammate()
    // below, but TeamFile.members is a flat array with one leadAgentId — nested
    // teammates land in the roster with no provenance and confuse the lead.
    const teamName = resolveTeamName({
      team_name
    }, appState);
    if (isTeammate() && teamName && name) {
      throw new Error('Teammates cannot spawn other teammates — the team roster is flat. To spawn a subagent instead, omit the `name` parameter.');
    }
    // In-process teammates cannot spawn background agents (their lifecycle is
    // tied to the leader's process). Tmux teammates are separate processes and
    // can manage their own background agents.
    if (isInProcessTeammate() && teamName && run_in_background === true) {
      throw new Error('In-process teammates cannot spawn background agents. Use run_in_background=false for synchronous subagents.');
    }

    // Check if this is a multi-agent spawn request
    // Spawn is triggered when team_name is set (from param or context) and name is provided
    if (teamName && name) {
      // Set agent definition color for grouped UI display before spawning
      const agentDef = subagent_type ? toolUseContext.options.agentDefinitions.activeAgents.find(a => a.agentType === subagent_type) : undefined;
      if (agentDef?.color) {
        setAgentColor(subagent_type!, agentDef.color);
      }
      const result = await spawnTeammate({
        name,
        prompt,
        description,
        team_name: teamName,
        use_splitpane: true,
        plan_mode_required: spawnMode === 'plan',
        model: model ?? agentDef?.model,
        agent_type: subagent_type
      }, toolUseContext);

      // Type assertion uses TeammateSpawnedOutput (defined above) instead of any.
      // This type is excluded from the exported outputSchema for dead code elimination.
      // Cast through unknown because TeammateSpawnedOutput is intentionally
      // not part of the exported Output union (for dead code elimination purposes).
      const spawnResult: TeammateSpawnedOutput = {
        status: 'teammate_spawned' as const,
        prompt,
        ...result.data
      };
      return {
        data: spawnResult
      } as unknown as {
        data: Output;
      };
    }

    const {
      selectedAgent,
      isForkPath
    } = await selectAgentForCall({
      subagent_type,
      prompt,
      readOnly,
      requestedEffort,
      teamName,
      toolUseContext,
      assistantMessage,
      appState
    });

    // Initialize the color for this agent if it has a predefined one
    if (selectedAgent.color) {
      setAgentColor(selectedAgent.agentType, selectedAgent.color);
    }

    // Resolve agent params for logging (these are already resolved in runAgent)
    const resolvedAgentModel = getAgentModel(selectedAgent.model, toolUseContext.options.mainLoopModel, isForkPath ? undefined : model, permissionMode);

    // Resolve effective isolation mode (explicit param overrides agent def)
    const effectiveIsolation = isolation ?? selectedAgent.isolation;

    void effectiveIsolation;
    const {
      enhancedSystemPrompt,
      forkParentSystemPrompt,
      promptMessages
    } = await buildAgentCallPrompt({
      prompt,
      isForkPath,
      assistantMessage,
      toolUseContext,
      appState,
      selectedAgent,
      resolvedAgentModel
    });
    const {
      metadata,
      isCoordinator,
      implicitBackgroundAllowed,
      shouldRunAsync
    } = resolveAgentRunMode({
      prompt,
      resolvedAgentModel,
      selectedAgent,
      startTime,
      run_in_background,
      toolUseContext
    });
    const {
      earlyAgentId,
      runAgentParams,
      wrapWithCwd,
      cleanupWorktreeIfNeeded
    } = await prepareAgentRun({
      appState,
      selectedAgent,
      effectiveIsolation,
      isolation,
      promptMessages,
      isForkPath,
      toolUseContext,
      canUseTool,
      shouldRunAsync,
      model,
      forkParentSystemPrompt,
      enhancedSystemPrompt,
      cwd,
      description,
      readOnly,
      requestedEffort,
      name
    });
    if (shouldRunAsync) {
      return launchAsyncAgentCall({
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
      });
    } else {
      return runSyncAgentCall({
        earlyAgentId,
        assistantMessage,
        selectedAgent,
        onProgress,
        promptMessages,
        prompt,
        toolUseContext,
        description,
        rootSetAppState,
        implicitBackgroundAllowed,
        name,
        runAgentParams,
        metadata,
        startTime,
        cleanupWorktreeIfNeeded,
        wrapWithCwd
      });
    }
  },
  isReadOnly() {
    return true; // delegates permission checks to its underlying tools
  },
  mayChangeFiles() {
    return true; // an inline sub-agent edits files the parent read (ownWrites.ts)
  },
  toAutoClassifierInput(input) {
    const i = input as AgentToolInput;
    const tags = [i.subagent_type, i.mode ? `mode=${i.mode}` : undefined].filter((t): t is string => t !== undefined);
    const prefix = tags.length > 0 ? `(${tags.join(', ')}): ` : ': ';
    return `${prefix}${i.prompt}`;
  },
  isConcurrencySafe() {
    return true;
  },
  userFacingName,
  userFacingNameBackgroundColor,
  getActivityDescription(input) {
    return input?.description ?? 'Running task';
  },
  async checkPermissions(input, context): Promise<PermissionResult> {
    const appState = context.getAppState();

    void appState;
    return {
      behavior: 'allow',
      updatedInput: input
    };
  },
  mapToolResultToToolResultBlockParam(data, toolUseID) {
    // Multi-agent spawn result
    const internalData = data as InternalOutput;
    if (typeof internalData === 'object' && internalData !== null && 'status' in internalData && internalData.status === 'teammate_spawned') {
      const spawnData = internalData as TeammateSpawnedOutput;
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: [{
          type: 'text',
          text: `Spawned successfully.
agent_id: ${spawnData.teammate_id}
name: ${spawnData.name}
team_name: ${spawnData.team_name}
The agent is now running and will receive instructions via mailbox.`
        }]
      };
    }
    if ('status' in internalData && internalData.status === 'remote_launched') {
      const r = internalData;
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: [{
          type: 'text',
          text: `Remote agent launched in CCR.\ntaskId: ${r.taskId}\nsession_url: ${r.sessionUrl}\noutput_file: ${r.outputFile}\nThe agent is running remotely. You will be notified automatically when it completes.\nBriefly tell the user what you launched and end your response.`
        }]
      };
    }
    if (data.status === 'async_launched') {
      const prefix = `Async agent launched successfully.\nagentId: ${data.agentId} (internal ID - do not mention to user. Use SendMessage with to: '${data.agentId}' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.`;
      const instructions = data.canReadOutputFile ? `Do not duplicate this agent's work — avoid working with the same files or topics it is using. Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.\noutput_file: ${data.outputFile}\nIf asked, you can check progress before completion by using ${FILE_READ_TOOL_NAME} or ${BASH_TOOL_NAME} tail on the output file.` : `Briefly tell the user what you launched and end your response. Do not generate any other text — agent results will arrive in a subsequent message.`;
      const text = `${prefix}\n${instructions}`;
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: [{
          type: 'text',
          text
        }]
      };
    }
    if (data.status === 'completed') {
      const worktreeData = data as Record<string, unknown>;
      const worktreeInfoText = worktreeData.worktreePath ? `\nworktreePath: ${worktreeData.worktreePath}\nworktreeBranch: ${worktreeData.worktreeBranch}` : '';
      // If the subagent completes with no content, the tool_result is just the
      // agentId/usage trailer below — a metadata-only block at the prompt tail.
      // Some models read that as "nothing to act on" and end their turn
      // immediately. Say so explicitly so the parent has something to react to.
      const contentOrMarker = data.content.length > 0 ? data.content : [{
        type: 'text' as const,
        text: '(Subagent completed but returned no output.)'
      }];
      // One-shot built-ins (Plan, WebResearcher…) are never continued via
      // SendMessage — the agentId hint and <usage> block are dead weight
      // (~135 chars per run). Telemetry doesn't parse this block (it uses
      // logEvent in finalizeAgentTool), so dropping is safe.
      // agentType is optional for resume compat — missing means show trailer.
      if (data.agentType && ONE_SHOT_BUILTIN_AGENT_TYPES.has(data.agentType) && !worktreeInfoText) {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: contentOrMarker
        };
      }
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: [...contentOrMarker, {
          type: 'text',
          text: `agentId: ${data.agentId} (use SendMessage with to: '${data.agentId}' to continue this agent)${worktreeInfoText}
<usage>total_tokens: ${data.totalTokens}
tool_uses: ${data.totalToolUseCount}
duration_ms: ${data.totalDurationMs}</usage>`
        }]
      };
    }
    data satisfies never;
    throw new Error(`Unexpected agent tool result status: ${(data as {
      status: string;
    }).status}`);
  },
  renderToolResultMessage,
  renderToolUseMessage,
  renderToolUseTag,
  renderToolUseProgressMessage,
  renderToolUseRejectedMessage,
  renderToolUseErrorMessage,
  renderGroupedToolUse: renderGroupedAgentToolUse
} satisfies ToolDef<InputSchema, Output, Progress>);
function resolveTeamName(input: {
  team_name?: string;
}, appState: {
  teamContext?: {
    teamName: string;
  };
}): string | undefined {
  if (!isAgentSwarmsEnabled()) return undefined;
  return input.team_name || appState.teamContext?.teamName;
}
