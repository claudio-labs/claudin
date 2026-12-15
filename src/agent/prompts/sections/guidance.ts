// The "# Session-specific guidance" section; moved out of prompts.ts.
import { getIsNonInteractiveSession } from 'src/platform/bootstrap/state.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import type { Command } from 'src/shared/types/command.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js'
import { GLOB_TOOL_NAME } from 'src/tools/GlobTool/prompt.js'
import { GREP_TOOL_NAME } from 'src/tools/GrepTool/prompt.js'
import { hasEmbeddedSearchTools } from 'src/agent/tools/embeddedTools.js'
import { ASK_USER_QUESTION_TOOL_NAME } from 'src/tools/AskUserQuestionTool/prompt.js'
import { isForkSubagentEnabled } from 'src/tools/AgentTool/forkSubagent.js'
import { isLeanAgentPromptEnabled } from 'src/tools/AgentTool/prompt.js'
import { prependBullets } from 'src/agent/prompts/sections/bullets.js'
import {
  buildLeanMultiHopItem,
  getAgentToolSection,
  MULTI_HOP_SEARCH_MIN_QUERIES,
} from 'src/agent/prompts/sections/agentRules.js'

/**
 * Session-variant guidance that would fragment the cacheScope:'global'
 * prefix if placed before SYSTEM_PROMPT_DYNAMIC_BOUNDARY. Each conditional
 * here is a runtime bit that would otherwise multiply the Blake2b prefix
 * hash variants (2^N). See PR #24490, #24171 for the same bug class.
 *
 * outputStyleConfig intentionally NOT moved here — identity framing lives
 * in the static intro pending eval.
 *
 * Exported for promptFeatureCoverage.test.ts: the bundle's
 * `--dump-system-prompt` renders with an empty tool registry, so this section
 * never reaches the characterization snapshot.
 *
 * `lean` is the v2 prompt: the denied-call and skill items in Claude Code's
 * shorter wording.
 *
 * `lean` is the v2 prompt: the denied-call item names no tool (AskUserQuestion
 * is deferred there), the multi-hop item keeps only the threshold, and there is
 * no skill item — the Skill tool's description carries its rules. Each was
 * said twice (2026-09-29, team memory `claude-code-2.1.284-wire-diff`).
 */
export function getSessionSpecificGuidanceSection(
  enabledTools: Set<string>,
  skillToolCommands: Command[],
  lean = false,
): string | null {
  const hasAskUserQuestionTool = enabledTools.has(ASK_USER_QUESTION_TOOL_NAME)
  const hasSkills =
    skillToolCommands.length > 0 && enabledTools.has(SKILL_TOOL_NAME)
  const hasAgentTool = enabledTools.has(AGENT_TOOL_NAME)
  const searchTools = hasEmbeddedSearchTools()
    ? `\`find\` or \`grep\` via the ${BASH_TOOL_NAME} tool`
    : `the ${GLOB_TOOL_NAME} or ${GREP_TOOL_NAME}`

  const items = [
    hasAskUserQuestionTool
      ? lean
        ? `If you don't know why a tool call was denied, ask the user.`
        : `If you do not understand why the user has denied a tool call, use the ${ASK_USER_QUESTION_TOOL_NAME} to ask them.`
      : null,
    getIsNonInteractiveSession()
      ? null
      : `If you need the user to run a shell command themselves (e.g., an interactive login like \`gcloud auth login\`), suggest they type \`! <command>\` in the prompt — the \`!\` prefix runs the command in this session so its output lands directly in the conversation.`,
    // isForkSubagentEnabled() varies at runtime (coordinator mode) — must be
    // post-boundary or it fragments the static prefix.
    hasAgentTool ? getAgentToolSection() : null,
    hasAgentTool
      ? isLeanAgentPromptEnabled()
        ? buildLeanMultiHopItem(searchTools, !lean)
        : // The delegation lane depends on isForkSubagentEnabled(): with fork off
          // (coordinator mode) omitting subagent_type spawns a FRESH agent, so
          // promising inherited context here would contradict the Agent tool's
          // own description in this same prompt.
          `Use ${searchTools} directly for a directed lookup (a specific file, class or function). When the question needs more than ${MULTI_HOP_SEARCH_MIN_QUERIES} dependent searches — tracing a feature, mapping a subsystem, finding every call site — delegate instead (the ${AGENT_TOOL_NAME} tool)${
            isForkSubagentEnabled()
              ? `: a fresh \`Code\` agent with the question written out, or — only when the question is about this conversation — a fork (no subagent_type), which inherits your context and re-reads it on every call`
              : ` — it starts fresh, so give it a self-contained task description`
          }: the fan-out of Grep and Read stays there and you get back only its report.`
      : null,
    hasSkills && !lean
      ? `/<skill-name> (e.g., /commit) is shorthand for users to invoke a user-invocable skill. When executed, the skill gets expanded to a full prompt. Use the ${SKILL_TOOL_NAME} tool to execute them. IMPORTANT: Only use ${SKILL_TOOL_NAME} for skills listed in its user-invocable skills section - do not guess or use built-in CLI commands.`
      : null,
  ].filter(item => item !== null)

  if (items.length === 0) return null
  return ['# Session-specific guidance', ...prependBullets(items)].join('\n')
}
