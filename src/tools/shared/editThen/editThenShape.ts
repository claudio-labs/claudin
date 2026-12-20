/**
 * Commands that ride another tool's call — `then` on Patch, Edit, Refactor,
 * Write and WaitFor, Git's `checks` — the light half: the flag, the schema
 * field and the shape of what ran. Kept apart from `editThen.ts` so the agent
 * loop (`toolOrchestration.ts`, `responseChain.ts`) can read the flag and a
 * result without loading the Bash permission pipeline that `editThen.ts`
 * imports.
 *
 * On by default since 2026-09-25; `CLAUDIN_EDIT_THEN=0` turns it off, and with
 * it the response guard it arms (toolOrchestration.ts). The edits' `then`
 * names the commit the user asked for unless `CLAUDIN_THEN_COMMIT=0`
 * (thenNamesCommit). One API request is one model
 * response, so an edit and the test that checks it cost two requests unless
 * they share one. In the session A/B, claudin ran the check in a call of its
 * own after ~0.9 edits a session where Claude Code chains `&& bun test` into
 * the same Bash, and in the real corpus an edit followed by a check is 3.2% of
 * all calls (team memory `request-count-levers-2026-09-24`). Saying so in the
 * prompt moved nothing (CLAUDIN_RESPONSE_CHAINS); this makes it a parameter of
 * the edit itself.
 *
 * Measured 2026-09-25 (session A/B, N=8): used in 8/8 sessions, calls −14%
 * against the base and the placebo, cost −7%, every session 18/18. The user
 * turned it on by default the same day.
 */
import { z } from 'zod/v4'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'

export const EDIT_THEN_ENV = 'CLAUDIN_EDIT_THEN'

export const MAX_THEN_COMMANDS = 3

/** On unless `=0`. Read per call; the schema reads it once, when it is built. */
export function isEditThenEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env[EDIT_THEN_ENV])
}

export const THEN_COMMIT_ENV = 'CLAUDIN_THEN_COMMIT'

/**
 * Whether the edit tools' `then` names the commit, on unless `=0`. Read when
 * the schema is built. 126 commits on the main thread over 12-13..19 came in a
 * call of their own right after an edit; `then` already ran them as Bash,
 * behind the check, and only its description never said so.
 */
function thenNamesCommit(): boolean {
  return !isEnvDefinedFalsy(process.env[THEN_COMMIT_ENV])
}

const THEN_DESCRIPTION = `Up to ${MAX_THEN_COMMANDS} shell commands to run once the edit has applied — the test, typecheck or build that checks it. They run in order and stop at the first that fails, and their output comes back in this result, so the check needs no call of its own. Nothing runs if the edit fails.`

const THEN_WITH_COMMIT_DESCRIPTION = `Up to ${MAX_THEN_COMMANDS} shell commands to run once the edit has applied — the test, typecheck or build that checks it, then the commit when the user asked for one. They run in order and stop at the first that fails, so the commit only follows a passing check, and their output comes back in this result: neither needs a call of its own. Nothing runs if the edit fails.`

// No `.max()`: a list past the limit failed the parse, and with it the whole
// edit, so the model re-sent the edit to trim its checks (3 of 5 sessions of
// build-project-ab round 4, 2026-09-29). runThen runs the first
// MAX_THEN_COMMANDS and lists the rest as not run.
const thenSchema = (description: string) =>
  z.array(z.string()).nullish().describe(description)

/**
 * The `then` field for an edit tool's input schema. With the flag off (`=0`),
 * or `on` false (a tool's own switch), it is absent at runtime, so the schema
 * sent to the API and the strict parse are what they were; the static type
 * always carries it, as an optional field nothing sets. A tool whose commands
 * run after something other than an edit says so in `description`.
 */
export function thenSchemaFields(
  on = true,
  description = thenNamesCommit() ? THEN_WITH_COMMIT_DESCRIPTION : THEN_DESCRIPTION,
): { then: ReturnType<typeof thenSchema> } {
  return (on && isEditThenEnabled() ? { then: thenSchema(description) } : {}) as {
    then: ReturnType<typeof thenSchema>
  }
}

/** A command list's commands, trimmed. `null`, `[]` and `""` are what a strict-schema provider sends for an unset field, so they mean none. */
export function thenCommands(list: readonly string[] | null | undefined): string[] {
  return (list ?? []).map(command => command.trim()).filter(command => command.length > 0)
}

/** How a call's tool-use line names its commands — the permission dialog shows it — or '' with none. */
export function thenLabel(list: readonly string[] | null | undefined): string {
  return list?.length ? ` · then ${list.join(' → ')}` : ''
}

/**
 * One command of `then`. `ran: false` is one not run: skipped after an earlier
 * failure, past MAX_THEN_COMMANDS (`overLimit`), for the reason in `notRun`,
 * or kept from running by a hook (`blocked`); `exitCode: null`, one
 * interrupted or sent to the background.
 */
export type ThenRun = {
  command: string
  ran: boolean
  exitCode: number | null
  output: string
  overLimit?: boolean
  /** Why it did not run, when that was not an earlier failure or the limit. */
  notRun?: string
  /** A hook kept it from running: a check that did not pass, as a failed one is. */
  blocked?: boolean
  /** What ran in its place: the command a PreToolUse hook rewrote it to. */
  rewrittenTo?: string
}

/** The output schema of a ThenRun, for the tools whose output schema lists `then`. */
export const thenRunSchema = () =>
  z.object({
    command: z.string(),
    ran: z.boolean(),
    exitCode: z.number().nullable(),
    output: z.string(),
    overLimit: z.boolean().optional(),
    notRun: z.string().optional(),
    blocked: z.boolean().optional(),
    rewrittenTo: z.string().optional(),
  })

/** Whether a command failed, or a hook kept it from running: a check that did not pass. */
export function runFailed(run: Pick<ThenRun, 'ran' | 'exitCode' | 'blocked'>): boolean {
  return (run.ran && run.exitCode !== 0) || run.blocked === true
}

/** Whether an edit's result carries a `then` command that did not pass — a failed check, for the response chain. */
export function thenFailed(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || !('then' in data)) return false
  const runs = (data as { then?: unknown }).then
  return (
    Array.isArray(runs) &&
    runs.some(run => typeof run === 'object' && run !== null && runFailed(run as ThenRun))
  )
}
