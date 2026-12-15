// The delegation rules of the session guidance: the Agent tool lanes and the multi-hop item; moved out of prompts.ts.
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { isForkSubagentEnabled } from 'src/tools/AgentTool/forkSubagent.js'
import {
  isLeanAgentPromptEnabled,
  isRunInBackgroundHidden,
} from 'src/tools/AgentTool/prompt.js'

/**
 * Both delegation lanes have to carry this: handing a search to an agent and
 * then running it yourself is the same waste with or without fork. It used to
 * live inside the non-fork arm of the ternary below, which is how it went
 * missing from the product — FORK_SUBAGENT has been ungated since 2026-07-26,
 * so the arm carrying it stopped rendering and a repo-wide grep for the rule
 * returned a single hit, in the branch that never ships. Outside the ternary
 * it cannot belong to one lane.
 */
const NO_DOUBLE_WORK_RULE =
  'Once you delegate a search or an investigation, let it run — do not also perform the same searches yourself.'

/** The fork lane's one sentence the Agent tool description does not carry. */
const SUB_AGENT_RULE =
  '**If you ARE a sub-agent** \u2014 execute directly; do not re-delegate.'

/**
 * Pure seam over the two delegation lanes, in the same spirit as
 * `buildHarnessItems` and `buildWorkContractSections`: `isForkSubagentEnabled()`
 * folds to a build-time constant, so the shipping shape is unreachable through
 * `getSystemPrompt` under `bun test` and only a parameterized builder lets a
 * test assert that BOTH arms carry the no-double-work rule.
 *
 * `lean` is CLAUDIN_LEAN_AGENT_PROMPT (see `isLeanAgentPromptEnabled`): the
 * fork lane repeats the Agent tool description's fork semantics, fresh-agent
 * default and inline/background choice, so it shrinks to what that
 * description does not say. The fork-off lane repeats nothing.
 *
 * `backgroundHidden` is `isRunInBackgroundHidden()`: where the Agent schema
 * omits `run_in_background` (`-p`, background tasks off), the fork lane stops
 * offering it — the rule the Agent tool description follows. No flag: the
 * clause has no function where the parameter does not exist.
 */
export function buildAgentToolSection(
  forkEnabled: boolean,
  lean = false,
  backgroundHidden = false,
): string {
  const inlineOrBackground = backgroundHidden
    ? 'Agents run **inline**, so you consume the report in the same turn.'
    : `Agents run **inline** by default, so you consume the report in the same turn; pass \`run_in_background: true\` when you'd rather keep working (or keep talking to the user) while it runs, and accept the report landing in a later turn.`
  const lane = forkEnabled
    ? lean
      ? SUB_AGENT_RULE
      : `Calling ${AGENT_TOOL_NAME} without a subagent_type creates a fork: the child inherits your context and re-reads all of it on every call it makes. With a subagent_type (\`Code\` or a named agent) it starts from your prompt alone. Either way its intermediate tool output stays out of your context \u2014 you get back only the report. Default to a fresh agent with a complete brief; fork only when the child needs what is in this conversation and a paragraph cannot carry it. ${inlineOrBackground} ${SUB_AGENT_RULE}`
    : `Use the ${AGENT_TOOL_NAME} tool with specialized agents when the task at hand matches the agent's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but they should not be used excessively when not needed.`
  return `${lane} ${NO_DOUBLE_WORK_RULE}`
}

export function getAgentToolSection(): string {
  return buildAgentToolSection(
    isForkSubagentEnabled(),
    isLeanAgentPromptEnabled(),
    isRunInBackgroundHidden(),
  )
}

/**
 * How many dependent searches make a question worth delegating instead of
 * running inline. Below this a direct Grep/Glob is cheaper than the round trip.
 */
export const MULTI_HOP_SEARCH_MIN_QUERIES = 3

/**
 * The multi-hop item under CLAUDIN_LEAN_AGENT_PROMPT. The Agent tool
 * description already says how to delegate (a fresh `Code` agent with the
 * question written out, a fork only for a question about this conversation,
 * only the report comes back), so this keeps what it does not say: search
 * directly for a directed lookup, and the threshold. It names no lane, so it
 * holds with fork off too.
 *
 * `directLookup` false (the v2 prompt): the compact Agent description that
 * family receives says "search directly" itself, so only the threshold is
 * left here.
 */
export function buildLeanMultiHopItem(searchTools: string, directLookup = true): string {
  const delegate = `more than ${MULTI_HOP_SEARCH_MIN_QUERIES} dependent searches, delegate it to the ${AGENT_TOOL_NAME} tool.`
  return directLookup
    ? `Use ${searchTools} directly for a directed lookup (a specific file, class or function); when the question needs ${delegate}`
    : `When the question needs ${delegate}`
}
