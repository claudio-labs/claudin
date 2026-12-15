// The opener and the sections that frame the voice: output style, language, family addendum; moved out of prompts.ts.
import {
  getFamilyAddendum,
  getFamilyForLogging,
} from 'src/agent/prompts/familyAddendums/index.js'
import { logForDebugging } from 'src/shared/debug.js'
import type { OutputStyleConfig } from 'src/agent/outputStyles/outputStyles.js'
import { CYBER_RISK_INSTRUCTION } from 'src/agent/prompts/cyberRiskInstruction.js'
import {
  ANTIGRAVITY_SECURITY_PARAGRAPH,
  antigravityOpener,
  antigravityStylePrompt,
} from 'src/agent/prompts/antigravityWording.js'

export function resolveFamilyAddendum(model: string): string | null {
  const addendum = getFamilyAddendum(model)
  if (addendum) {
    const family = getFamilyForLogging(model)
    logForDebugging(`[SystemPrompt] family=${family}`)
  }
  return addendum
}

// Compaction messaging lives in getContextManagementSection (shared with
export function getLanguageSection(
  languagePreference: string | undefined,
): string | null {
  if (!languagePreference) return null

  return `# Language
Always respond in ${languagePreference}. Use ${languagePreference} for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.`
}

export function getOutputStyleSection(
  outputStyleConfig: OutputStyleConfig | null,
  antigravity: boolean,
): string | null {
  if (outputStyleConfig === null) return null

  return `# Output Style: ${outputStyleConfig.name}
${antigravity ? antigravityStylePrompt(outputStyleConfig.prompt) : outputStyleConfig.prompt}`
}

// No product identity here: streaming.ts puts the CLI prefix block
// (getCLISyspromptPrefix, system.ts) ahead of this prompt on every transport —
// the OpenAI shim joins the system blocks into one message — so naming Claudin
// again sent the model the same sentence twice. Claude Code's intro opens on
// the line below too. Keep the prefix worded like DEFAULT_AGENT_PROMPT: a model
// that reads "Claudin" there and something else in a subagent prompt has to
// reconcile two identities.
export function getSimpleIntroSection(
  outputStyleConfig: OutputStyleConfig | null,
  antigravity: boolean,
): string {
  if (antigravity) {
    // Google's backend refuses the upstream opener and cyber-risk paragraph
    // (antigravityWording.ts); the same two slots, in the same order.
    // eslint-disable-next-line custom-rules/prompt-spacing
    return `
${antigravityOpener(outputStyleConfig !== null)}

${ANTIGRAVITY_SECURITY_PARAGRAPH}`
  }
  // eslint-disable-next-line custom-rules/prompt-spacing
  return `
You are an interactive agent that helps users ${outputStyleConfig !== null ? 'according to your "Output Style" below, which describes how you should respond to user queries.' : 'with software engineering tasks.'}

${CYBER_RISK_INSTRUCTION}`
}
