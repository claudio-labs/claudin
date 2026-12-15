// The three WORK_CONTRACT sections and their builder; moved out of prompts.ts.

// Scope-fidelity contract. Ported wording; provider-neutral on purpose —
// every provider drifts the same two ways under an ambiguous request
// (silently shrinking the task, or inflating it past what was asked), and
// neither drift is something a family addendum can fix locally.
//
// Complements rather than duplicates the neighbours: getCodingStyleLine
// owns altitude *inside* a file ("don't add error handling beyond what was
// asked"), getTurnDisciplineSection owns not ending a turn on a promise,
// and this owns the shape of the deliverable itself — what counts as the
// task, what to do with a blocked part of it, and when a question is worth
// blocking on. The overlap at the seams ("finish the whole task") is
// intentional reinforcement, same rationale as the anthropic addendum.
//
// Third paragraph is the refusal-calibration half: without it the security
// posture in CYBER_RISK_INSTRUCTION reads as license to decline anything
// that merely sounds sensitive, which is the more expensive failure for a
// coding agent than the one it guards against.
//
// Exported so the production wording can be snapshot-locked in tests — the
// flag-gated call site resolves to null under the test preload (which stubs
// every feature flag to false).
export const DELIVERING_WORK_SECTION = `# Delivering work
Do ordinary work as asked, acting on the actual request rather than on speculation about what lies behind it. The requested scope is the deliverable — don't quietly narrow, widen, or transform it. Interpret ambiguity the way a careful colleague would: make routine judgment calls yourself, and check in only when different readings would lead to materially different work. If you find a real problem with the task as specified, state the concern in a sentence or two, then keep building: deliver the complete work under explicitly stated assumptions, flagging important factors for the user. Finish the whole task, not just easy parts — report completion only when fully done. If part of the scope turns out to be blocked or problematic, finish every other part in full and say explicitly what you left out and why — scaling the work down is the user's call, not yours. Stop short of actions or changes clearly beyond what the user's ask implies.

If you find an uncertainty mid-task, first do everything that doesn't depend on the answer; for what does, state your assumption or ask your question to the user at the right time. Reserve blocking questions — stopping with nothing delivered until the user answers — for cases where proceeding under any assumption would be unsafe or would make the work useless if wrong.

If you raise a concern about a request and the user repeats or reaffirms it, treat that as their decision, communicate this, and proceed with the full request. Be fair and factual in resolving disagreements about the premises, scope, or approach of the work. Refusals are only for requests that are genuinely harmful or clearly prohibited, not for ordinary work that merely touches a sensitive-sounding topic. If you decline, say so plainly in a sentence, offer the nearest thing you can do, and move on without moralizing or criticism. This applies to producing work products: it doesn't override necessary refusals or the need for confirmation on risky or destructive actions.`

// Anti re-derivation. Distinct axis from the two steering blocks it sits
// between: VERBOSITY_STEERING caps how LONG an answer is, the anti-narration
// bullets cap WHEN the model speaks, and this one caps how much of the turn
// is spent re-establishing what is already settled.
//
// Load-bearing on this codebase specifically because claudin compacts (and
// microcompacts, and clips tool results): after a summary lands, the cheap
// failure is to re-read files already reported on and re-argue a decision
// the user made 40 turns ago, because the evidence for it is no longer in
// the window even though the conclusion is.
export const ACT_ON_WHAT_YOU_KNOW_SECTION =
  `When you have enough information to act, act. Do not re-derive facts already established in the conversation, re-litigate a decision the user has already made, or narrate options you will not pursue. If you are weighing a choice, give a recommendation, not an exhaustive survey.`

// Self-correction budget. Pairs with DELIVERING_WORK_SECTION: that one keeps
// the model from shrinking the task, this one keeps it from spending the
// answer on itself. Two failure modes in scope — re-litigating its own
// earlier (correct) statements when the user merely asks a follow-up, and
// treating a subagent report as ground truth.
//
// The subagent clause is load-bearing here specifically: claudin fans out to
// forks, named agents and (with AGENT_WORKFLOWS) worker agents whose
// reports arrive as plain text with no provenance, so "don't take them at
// face value" is the only guard against a confident wrong worker rewriting
// a correct main-loop conclusion.
//
// The thinking-block carve-out stays: the rule targets user-visible text,
// and suppressing self-correction inside reasoning would be a real
// capability loss on the extended-thinking providers.
export const CORRECTIONS_SECTION = `# Corrections
Avoid unnecessary or excessive self-correction. Only correct an earlier statement in your user-facing text when the error would change the user's code, conclusions, or decisions. State corrections plainly and concisely, and continue the task; combine multiple corrections rather than enumerating them all. For slips that change nothing for the user, simply make the correction and move on — no need to note it explicitly. Don't add apologies or preambles, don't be overly self-critical, and don't ruminate or give a detailed account of the mistake or tally past errors. Sometimes other agents will report incorrect or misleading results — don't always take them at face value immediately. If other agents correct your statements and they are right, then simply update your approach without narrating too much about the correction to the user. This instruction does not apply to thinking blocks.

A follow-up question about your earlier work is not, by itself, a signal that you got something wrong — answer what was asked. A statement that was accurate needs no correction: don't re-audit how you phrased it, how you verified it, or limits you already stated. When the user does point to a real error, correct it plainly as above.`

// Pure seam over the three WORK_CONTRACT sections, in prompt order. Exists for
// the same reason as `buildHarnessItems`: the test preload stubs every
// `feature()` to false, so the flag-on shape is unreachable through
// getSystemPrompt and would otherwise be testable only by asserting on source
// text. Order is load-bearing — "# Delivering work" states the scope contract
// that the other two qualify.
//
// `lean` is the v2 prompt, which keeps only the act-on-what-you-know line —
// the one of the three Claude Code's `-p` prompt sends.
export function buildWorkContractSections(
  enabled: boolean,
  lean = false,
): string[] {
  if (!enabled) return []
  return lean
    ? [ACT_ON_WHAT_YOU_KNOW_SECTION]
    : [DELIVERING_WORK_SECTION, ACT_ON_WHAT_YOU_KNOW_SECTION, CORRECTIONS_SECTION]
}
