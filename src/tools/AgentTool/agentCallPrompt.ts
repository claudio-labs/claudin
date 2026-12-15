// The system prompt and prompt messages AgentTool.call() hands a spawn: the parent's for a fork, the agent's own otherwise (moved from AgentTool.tsx).
import type { Message as MessageType, AssistantMessage } from 'src/shared/types/message.js';
import type { AppState } from 'src/terminal/state/AppState.js';
import type { ToolUseContext } from 'src/tools/Tool.js';
import { enhanceSystemPromptWithEnvDetails, getSystemPrompt } from 'src/agent/prompts/prompts.js';
import { logForDebugging } from 'src/shared/debug.js';
import { errorMessage } from 'src/shared/errors.js';
import { createUserMessage } from 'src/agent/messages/messages.js';
import { buildEffectiveSystemPrompt } from 'src/agent/systemPrompt.js';
import { buildForkedMessages } from 'src/tools/AgentTool/forkSubagent.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';

type AgentCallPromptDeps = {
  prompt: string;
  isForkPath: boolean;
  assistantMessage: AssistantMessage;
  toolUseContext: ToolUseContext;
  appState: AppState;
  selectedAgent: AgentDefinition;
  resolvedAgentModel: string;
};

export async function buildAgentCallPrompt({
  prompt,
  isForkPath,
  assistantMessage,
  toolUseContext,
  appState,
  selectedAgent,
  resolvedAgentModel
}: AgentCallPromptDeps) {
  // System prompt + prompt messages: branch on fork path.
  //
  // Fork path: child inherits the PARENT's system prompt (not FORK_AGENT's)
  // for cache-identical API request prefixes. Prompt messages are built via
  // buildForkedMessages() which clones the parent's full assistant message
  // (all tool_use blocks) + placeholder tool_results + per-child directive.
  //
  // Normal path: build the selected agent's own system prompt with env
  // details, and use a simple user message for the prompt.
  let enhancedSystemPrompt: string[] | undefined;
  let forkParentSystemPrompt: ReturnType<typeof buildEffectiveSystemPrompt> | undefined;
  let promptMessages: MessageType[];
  // Fork requires the parent's assistant message to clone its tool_use blocks.
  // Programmatic callers may omit it; fall back to the normal isolated path
  // rather than dereferencing undefined in buildForkedMessages.
  const canFork = isForkPath && assistantMessage !== undefined;
  if (canFork) {
    if (toolUseContext.renderedSystemPrompt) {
      forkParentSystemPrompt = toolUseContext.renderedSystemPrompt;
    } else {
      // Fallback: recompute. May diverge from parent's cached bytes if
      // GrowthBook state changed between parent turn-start and fork spawn.
      const mainThreadAgentDefinition = appState.agent ? appState.agentDefinitions.activeAgents.find(a => a.agentType === appState.agent) : undefined;
      const additionalWorkingDirectories = Array.from(appState.toolPermissionContext.additionalWorkingDirectories.keys());
      const defaultSystemPrompt = await getSystemPrompt(toolUseContext.options.tools, toolUseContext.options.mainLoopModel, additionalWorkingDirectories, toolUseContext.options.mcpClients);
      forkParentSystemPrompt = buildEffectiveSystemPrompt({
        mainThreadAgentDefinition,
        toolUseContext,
        customSystemPrompt: toolUseContext.options.customSystemPrompt,
        defaultSystemPrompt,
        appendSystemPrompt: toolUseContext.options.appendSystemPrompt
      });
    }
    promptMessages = buildForkedMessages(prompt, assistantMessage);
  } else {
    try {
      const additionalWorkingDirectories = Array.from(appState.toolPermissionContext.additionalWorkingDirectories.keys());

      // All agents have getSystemPrompt - pass toolUseContext to all
      const agentPrompt = selectedAgent.getSystemPrompt({
        toolUseContext
      });


      // Apply environment details enhancement
      enhancedSystemPrompt = await enhanceSystemPromptWithEnvDetails([agentPrompt], resolvedAgentModel, additionalWorkingDirectories);
    } catch (error) {
      logForDebugging(`Failed to get system prompt for agent ${selectedAgent.agentType}: ${errorMessage(error)}`);
    }
    promptMessages = [createUserMessage({
      content: prompt
    })];
  }
  return {
    enhancedSystemPrompt,
    forkParentSystemPrompt,
    promptMessages
  };
}
