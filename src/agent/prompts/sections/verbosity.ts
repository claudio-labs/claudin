// The VERBOSITY_STEERING section and its runtime switch; moved out of prompts.ts.
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { feature } from 'bun:bundle'

// Roadmap #4 (token-efficiency): a length-ceiling nudge on final prose answers,
// aimed at the most expensive token class (output). Deliberately targets answer
// LENGTH, not when the model speaks. Exported so prompts.test.ts can snapshot the
// wording (the test preload stubs feature() to false, so the integrated path
// can't be exercised there).
export const VERBOSITY_STEERING_SECTION = `Default to the shortest response that fully answers the question. Prefer a few sentences over multiple paragraphs, and a short list over a long one, unless the user asks for depth or the task genuinely needs it. Don't pad answers with restated context, caveats, or summaries of what the user can already see.`

// Default-ON at runtime, opt-out via CLAUDIN_VERBOSITY_STEERING=0 (also
// false/no/off). The
// VERBOSITY_STEERING build flag compiles the section path in; this env check
// gates it at runtime (and lets the same binary be A/B'd per-side, e.g.
// scripts/bench/perf/cache-ab-bench.ts --workload=prose). Pure env read, no
// feature() gate, so it stays testable under the feature()-stubbed preload.
export function isVerbositySteeringEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_VERBOSITY_STEERING)
}

// Lives in the dynamic section registry → lands AFTER
// SYSTEM_PROMPT_DYNAMIC_BOUNDARY (cacheScope:null), so it never fragments the
// cached prefix. A null factory result is filtered by getSystemPrompt and
// resolveSystemPromptSections.
export function getVerbositySection(): string | null {
  if (!feature('VERBOSITY_STEERING')) return null
  if (!isVerbositySteeringEnabled()) return null
  return VERBOSITY_STEERING_SECTION
}
