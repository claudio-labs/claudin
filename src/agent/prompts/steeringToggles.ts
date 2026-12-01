import { isEnvDefinedFalsy, isEnvTruthy } from 'src/shared/envUtils.js'

// Runtime opt-out for the static steering block with enough mass in the
// cacheable prefix to be worth measuring: the WORK_CONTRACT sections (~885
// tokens across "# Delivering work", the act-on-what-you-know line and
// "# Corrections"). Default ON; `CLAUDIN_WORK_CONTRACT=0` (also false/no/off)
// subtracts them. The ANTI_NARRATION text and its `CLAUDIN_ANTI_NARRATION`
// twin were removed from every system prompt on 2026-09-23.
//
// WHY THESE EXIST. The build flags of the same name already gate this text,
// but `feature()` folds to a literal at build time, so reaching both arms of
// an A/B means building twice and comparing two bundles — the mistake that
// made the clip-pin A/B uncitable (see the header of
// scripts/bench/ab/lean-tool-prompts-ab.ts). Every other A/B in
// scripts/bench/ab/ flips ONE killswitch on ONE build; this is that killswitch
// for the steering lane, and `CLAUDIN_TOOL_PROMPT_TIER` in toolPromptTier.ts
// is the precedent.
//
// REACH: only where the matching `feature()` flag is on. With the flag off the
// text is compiled out and `=0` here is a no-op — the env can subtract the
// sections, never add them back.
//
// CACHE. Unlike CLAUDIN_VERBOSITY_STEERING, the blocks these gate live BEFORE
// SYSTEM_PROMPT_DYNAMIC_BOUNDARY, i.e. inside the cacheScope:'global' prefix.
// That is safe here only because an env var is constant for the life of the
// process: it yields two possible prefix texts across all runs rather than a
// bit that flips mid-session, and the default (unset) branch is byte-identical
// to what ships today. Do NOT extend this pattern to anything that can change
// while a session is running — that is the 2^N prefix-hash fragmentation the
// comment above getSessionSpecificGuidanceSection in prompts.ts is about.
//
// Pure env reads, no `feature()` gate, so they stay exercisable under the
// feature()-stubbed test preload.
export function isWorkContractEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_WORK_CONTRACT)
}

/**
 * The four sub-agent-only notes in `SUBAGENT_NOTES_BULLETS` (where a report
 * goes, who can authorize the agent, tool-result provenance, summarization) —
 * ~270 tokens on EVERY sub-agent request, which is what earns them a
 * killswitch. `CLAUDIN_SUBAGENT_NOTES=0` subtracts them.
 *
 * No `feature()` twin, unlike the two above: there is no build flag gating this
 * text, so the env var is the whole gate and the strings are always compiled
 * in. The sub-agent prompt is assembled per spawn and is not part of the
 * `cacheScope:'global'` prefix, so flipping this does not fragment it.
 */
export function isSubagentNotesEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_SUBAGENT_NOTES)
}

/*
 * The three request-count levers of 2026-09-24 (team memory
 * `request-count-levers-2026-09-24`). One request is one model response, and
 * calls in one response already share it, so each lever merges turns the
 * model spends in sequence. Each is an A/B arm and OFF until promoted: `=1`
 * adds its text, unset leaves every prompt byte-identical. Process-constant,
 * like the toggles above.
 *
 * All three are PARKED since 2026-09-25, off by the user's decision after the
 * session A/B `/tmp/session-cache-ab/20260925-035538` (N=5, Opus 5.5 medium;
 * transcripts under ~/.claudin/projects/-tmp-session-cache-ab-20260925-035538-*,
 * re-read with scripts/bench/ab/turn-taxonomy.ts). Each note below says what
 * it did and what would have to change before measuring it again.
 */

/**
 * `CLAUDIN_RESPONSE_CHAINS=1`: calls in one response run in the order written,
 * so an edit and the check that verifies it can share a response. It adds one
 * `# Harness` bullet (`RESPONSE_CHAINS_HARNESS_BULLET`), moves the git
 * protocol's read step into the last check's response (BashTool/prompt.ts),
 * and arms the guard that skips the tests, builds, shell and git commands
 * behind a failed call (agent/tools/responseChain.ts).
 *
 * Parked: the model barely changed — 17.2 API calls against 18.0, the same
 * number of test runs alone after a clean edit, and no git read moved into a
 * check's response. The guard fired once and no commit followed a failure.
 * Prompt text did not buy the chaining, so a retry needs a capability instead
 * of a sentence.
 */
export function isResponseChainsEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_RESPONSE_CHAINS)
}

/**
 * `CLAUDIN_ONE_PATCH_CHANGE=1`: the Anthropic addendum names a change's tests
 * and docs as part of its ONE Patch — the census found code, tests and README
 * patched in three calls over files already read.
 *
 * Parked: it worked and cost more. Split edits fell from 12 to 0 and API calls
 * 13% (15.2 against 17.5 over both arms that carried it), but the average
 * session cost 5–12% more: ~40% more thinking, and a big Patch whose hunk
 * missed was re-sent whole. Measure it again once a failed hunk can be fixed
 * without re-sending the patch.
 */
export function isOnePatchChangeEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_ONE_PATCH_CHANGE)
}

/**
 * `CLAUDIN_SUBAGENT_BATCHING=1`: one Notes line telling a fresh sub-agent that
 * independent calls share a response (`getSubagentBatchingNote` in
 * prompts.ts). Its prompt never carries the main thread's `# Harness`.
 *
 * Parked: inconclusive. On scripts/bench/ab/subagent-batching-ab.ts every arm
 * answered in 2–3 calls with one Bash loop, so the note had nothing to cut.
 * It needs a fixture whose base arm serializes, e.g. per-file facts that only
 * a Read shows.
 */
export function isSubagentBatchingEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_SUBAGENT_BATCHING)
}

/*
 * Round 2 of the request-count levers (2026-09-25), after the analysis of run
 * 20260925-035538 found where claudindev's extra calls against Claude Code go:
 * the commit and the orientation. Same shape as the three above — `=1` turns
 * it on, unset leaves every prompt byte-identical. PARKED after the session
 * A/B `/tmp/session-cache-ab/20260925-061930` (N=5, Opus 5.5 medium), like the
 * three above. Of its siblings, CLAUDIN_READ_GLOBS (FileReadTool/readGlobs.ts)
 * is parked too, and CLAUDIN_READONLY_GLOBS (BashTool/readOnlyValidation.ts)
 * was promoted.
 */

/**
 * `CLAUDIN_ONE_CALL_COMMIT=1`: the git protocol commits the session's own
 * changes in ONE Git call, which may share the response with the last edit or
 * check (BashTool/prompt.ts); only changes it did not make are read first. It
 * also arms the guard in agent/tools/responseChain.ts, which is what makes a
 * commit in the same response as an edit safe: a failed call before it skips it.
 *
 * Parked: 3 of 5 sessions committed in one call, and git-only calls fell from
 * 1.6 to 1.4 a session (Claude Code 0.4), but the arm spent 20.8 API calls
 * against 17.0 and cost 6.8% more — in edits and orientation the flag does not
 * touch, and the guard skipped nothing. With the two glob flags (the combo
 * arm) the session took 15.6 calls and cost 8.2% less, which the placebo
 * matched on calls (15.6, and 2.8% less). Measure it again at N≥10.
 */
export function isOneCallCommitEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_ONE_CALL_COMMIT)
}

/*
 * The patch-thinking levers of 2026-10-21 (team memory
 * `thinking-gap-is-patch-shape-2026-10-21`). On Opus 5.5 claudin thinks about
 * twice what Claude Code does, and the excess sits in the batched Patch
 * workflow: the Read turns that gather a multi-file change and the Patch that
 * lands it. Each lever is an A/B arm, OFF until promoted: `=1` changes its
 * text, unset leaves every prompt byte-identical. Process-constant, like the
 * toggles above, and read once at module load by the prompts they change.
 */

/**
 * `CLAUDIN_LEAN_PATCH_PROMPT=1`: the Patch description drops the format rules
 * patchFormat.ts now rescues on its own — a fragment `@@` anchor, the anchor
 * restated as the hunk's first line, one section per file, the order of bare
 * hunks — so the model has fewer rules to check before it sends a patch.
 */
export function isLeanPatchPromptEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_LEAN_PATCH_PROMPT)
}

/**
 * `CLAUDIN_SOFT_BATCH=1`: a multi-file change is still ONE Patch, but neither
 * the Anthropic addendum nor the Patch description asks for every file to be
 * Read first in a single message, nor calls one patch per file the
 * anti-pattern — the instruction that gathers the whole plan into one turn.
 */
export function isSoftBatchEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_SOFT_BATCH)
}

/*
 * The Gemini addendum levers of 2026-11-30: two notes agy 1.5.20's prompt
 * carries that claudin's Gemini family did not. Both ride the Gemini addendum
 * only (familyAddendums/gemini.ts), as the A/B vehicle — the shapes note is
 * model-agnostic and may graduate to BashTool/prompt.ts if it wins. OFF until
 * promoted: `=1` adds the bullet, unset leaves every prompt byte-identical.
 * Process-constant, like the toggles above, and read per call by
 * getGeminiAddendum so a test can flip them.
 */

/**
 * `CLAUDIN_BASH_PREFIX_SHAPES=1`: a bullet naming the command shapes that make
 * "always allow" save a whole-command rule instead of a prefix one — an env
 * assignment ahead of the binary, a wrapper (`timeout`, `env`, `nice`), a
 * `$(...)` in the first two tokens. The census of 2026-11-30
 * (scripts/bench/tokens/addendum-lever-census.ts, 90 days, 41,654 Bash calls)
 * put those at 9.0% of all calls against 24.8% that already save a prefix
 * rule. Named for its content, not its family.
 */
export function isBashPrefixShapesEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_BASH_PREFIX_SHAPES)
}

/**
 * `CLAUDIN_GEMINI_BATCH_EDITS=1`: the batched-edits clause the Anthropic
 * addendum already carries — a multi-file change as ONE Patch with a section
 * per file, the files Read first in a single message — for the Gemini family,
 * which gets only the harness bullet that covers searches and reads. The
 * same census put split edit runs at 23% of runs on Claude, 4% of them with
 * every file read beforehand; there was no Gemini session to count.
 */
export function isGeminiBatchEditsEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_GEMINI_BATCH_EDITS)
}

/**
 * `CLAUDIN_ANTIGRAVITY_PROMPT=0`: the killswitch for the Antigravity wording
 * (antigravityWording.ts) — the four system-prompt lines reworded because
 * Google's Code Assist backend refuses Claude Code's sentences with a 429.
 * Default ON, since without it an Antigravity profile cannot complete a turn;
 * `=0` restores the upstream sentences there, for the day the block is gone
 * or the wording is under suspicion. The base-URL half of the gate is read
 * beside the wording, not here: this file is process-constant env only.
 */
export function isAntigravityPromptRewriteEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_ANTIGRAVITY_PROMPT)
}
