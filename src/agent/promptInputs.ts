/**
 * The prompt a main-thread turn goes out with — system prompt, user context
 * and system context — rendered from the memos behind them. A turn renders it
 * at its start, and the query loop renders it again after a compaction in the
 * turn (QueryParams.renderPromptInputs): the compaction's cleanup clears those
 * memos, and a turn that kept its first copy wrote the new prefix under the
 * old date and cwd while the next turn wrote it again (64b47fe7 331k, Mac
 * 33edafa9 190k, 12-13..18 census).
 *
 * Two callers, two assemblies, each kept as it was. The REPL fetches all
 * three parts and lets buildEffectiveSystemPrompt pick the override, the
 * coordinator's, the agent's, the custom or the default prompt. The SDK engine
 * skips the default prompt and the system context under a custom prompt
 * (fetchSystemPromptParts) and adds the memory-mechanics prompt when its
 * caller wired a memory directory. Both add the coordinator's user context.
 */
import { feature } from 'bun:bundle'
import { getSystemContext, getUserContext } from 'src/agent/context.js'
import { getSystemPrompt } from 'src/agent/prompts/prompts.js'
import { fetchSystemPromptParts } from 'src/agent/queryContext.js'
import { getScratchpadDir, isScratchpadEnabled } from 'src/agent/scratchpad.js'
import { buildEffectiveSystemPrompt } from 'src/agent/systemPrompt.js'
import { asSystemPrompt, type SystemPrompt } from 'src/agent/systemPromptType.js'
import type { MCPServerConnection } from 'src/mcp/types.js'
import { loadMemoryPrompt } from 'src/memory/memdir/memdir.js'
import { hasMemoryPathOverride } from 'src/memory/memdir/paths.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Tools, ToolUseContext } from 'src/tools/Tool.js'

// `feature()` must sit DIRECTLY in a ternary condition - the build folds it in
// place and any other form throws.
/* eslint-disable @typescript-eslint/no-require-imports */
const getCoordinatorUserContext: (
  mcpClients: ReadonlyArray<{ name: string }>,
  scratchpadDir?: string,
) => { [k: string]: string } = feature('COORDINATOR_MODE')
  ? require('src/agent/coordinator/coordinatorMode.js').getCoordinatorUserContext
  : () => ({})
/* eslint-enable @typescript-eslint/no-require-imports */

/** What a caller renders for a turn: the three pieces of the prompt-cache prefix. */
export type PromptInputs = {
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
}

/** What every render reads besides the memos: the turn's tools, model, extra directories and MCP clients. */
type PromptSources = {
  tools: Tools
  mainLoopModel: string
  additionalWorkingDirectories: string[]
  mcpClients: MCPServerConnection[]
}

/** The builders a render reads, one seam for a test to hand in its own. */
export type PromptReaders = {
  getSystemPrompt: typeof getSystemPrompt
  getUserContext: typeof getUserContext
  getSystemContext: typeof getSystemContext
  fetchSystemPromptParts: typeof fetchSystemPromptParts
  /** CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: the caller wired a memory directory and the model needs to know how to use it. */
  memoryMechanicsPrompt: () => Promise<string | null>
}

const READERS: PromptReaders = {
  getSystemPrompt,
  getUserContext,
  getSystemContext,
  fetchSystemPromptParts,
  memoryMechanicsPrompt: async () => (hasMemoryPathOverride() ? loadMemoryPrompt() : null),
}

function withCoordinatorContext(
  base: { [k: string]: string },
  mcpClients: MCPServerConnection[],
): { [k: string]: string } {
  return {
    ...base,
    ...getCoordinatorUserContext(mcpClients, isScratchpadEnabled() ? getScratchpadDir() : undefined),
  }
}

/** The REPL's turn. */
export async function renderReplPromptInputs(
  sources: PromptSources & {
    mainThreadAgentDefinition: AgentDefinition | undefined
    toolUseContext: Pick<ToolUseContext, 'options'>
    customSystemPrompt: string | undefined
    appendSystemPrompt: string | undefined
  },
  readers: PromptReaders = READERS,
): Promise<PromptInputs> {
  const [defaultSystemPrompt, baseUserContext, systemContext] = await Promise.all([
    readers.getSystemPrompt(
      sources.tools,
      sources.mainLoopModel,
      sources.additionalWorkingDirectories,
      sources.mcpClients,
    ),
    readers.getUserContext(),
    readers.getSystemContext(),
  ])
  return {
    systemPrompt: buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: sources.mainThreadAgentDefinition,
      toolUseContext: sources.toolUseContext,
      customSystemPrompt: sources.customSystemPrompt,
      defaultSystemPrompt,
      appendSystemPrompt: sources.appendSystemPrompt,
    }),
    userContext: withCoordinatorContext(baseUserContext, sources.mcpClients),
    systemContext,
  }
}

/** The SDK engine's turn (QueryEngine). */
export async function renderSdkPromptInputs(
  sources: PromptSources & {
    customSystemPrompt: string | undefined
    appendSystemPrompt: string | undefined
  },
  readers: PromptReaders = READERS,
): Promise<PromptInputs> {
  const { customSystemPrompt, appendSystemPrompt } = sources
  const { defaultSystemPrompt, userContext, systemContext } = await readers.fetchSystemPromptParts({
    tools: sources.tools,
    mainLoopModel: sources.mainLoopModel,
    additionalWorkingDirectories: sources.additionalWorkingDirectories,
    mcpClients: sources.mcpClients,
    customSystemPrompt,
  })
  // An explicit opt-in: a caller with a custom prompt who set the memory path
  // override layers its own policy on top through appendSystemPrompt.
  const memoryMechanicsPrompt = customSystemPrompt !== undefined ? await readers.memoryMechanicsPrompt() : null
  return {
    systemPrompt: asSystemPrompt([
      ...(customSystemPrompt !== undefined ? [customSystemPrompt] : defaultSystemPrompt),
      ...(memoryMechanicsPrompt ? [memoryMechanicsPrompt] : []),
      ...(appendSystemPrompt ? [appendSystemPrompt] : []),
    ]),
    userContext: withCoordinatorContext(userContext, sources.mcpClients),
    systemContext,
  }
}
