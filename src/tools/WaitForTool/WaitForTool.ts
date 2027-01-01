/**
 * WaitFor — poll a shell command until a regex matches, its output settles,
 * or a timeout elapses, and return ONE result.
 *
 * Replaces the `sleep N && check` loop, where every poll is a full API
 * round-trip carrying the whole context (134 of 1,044 calls in the
 * 2026-09-04..08 census). ON by default; `CLAUDIN_DISABLE_WAITFOR_TOOL=1`
 * removes the tool (and with it the Bash sleep redirect, see redirect.ts).
 * Permissions delegate to the Bash rules exactly like Monitor: a saved
 * "don't ask again" lands as a `Bash(prefix:*)` rule.
 *
 * One wait may run 1800 s, the Monitor's 30 minutes, since 2026-10-31: at 600 s
 * a CI run of 20–84 min came back as a timeout and was polled again — 25 of
 * the 30 CI waits in the 10-25..31 census, 29 re-polls after a timeout in all,
 * each a request at full context. The turn was blocked that long anyway, only
 * in 10-minute slices. `CLAUDIN_WAITFOR_MAX_TIMEOUT_S` sets the cap (`=600`
 * restores the old one). The schema and the call form state the value set
 * when the module loads (limits.ts); each call is also capped by the value at
 * call time, so one that settings.json applies later still caps the waits.
 *
 * A wait also ends when its thread has something to read: a background task's
 * notice, a Monitor event, a prompt typed meanwhile or a message sent to the
 * sub-agent — what the next tool round delivers (midTurnDrain.ts). Nothing
 * reaches the model while a tool runs: on 2026-11-28 a main thread waited 36
 * minutes in three waits on agents that had already ended.
 *
 * A wait also ends as `failing` when its poll cannot succeed: the same error
 * from a non-zero exit, `FAILING_POLLS` polls in a row, that names a mistake
 * in the command itself (`PERMANENT_FAILURE_RE`) on the first or last line of
 * the output. In the 11-29..12-01 census a
 * `gh … --jq` filter with a jq compile error polled 49 times over 25 minutes
 * to its timeout, and the status never said the poll exited non-zero; it now
 * names the last poll's exit code. A refused connection or a file not there
 * yet is what a wait is for, so neither ends it.
 *
 * `then` (on unless `CLAUDIN_WAITFOR_THEN=0`, and off with every `then` under
 * CLAUDIN_EDIT_THEN=0) runs once the wait ends, through the runner the edit
 * tools use (editThen.ts): 70 of 167 waits on the main thread over 12-13..19
 * were followed by a `tail` or `cat` of their own, often of the log the wait
 * named. A wait that got what it waited for (`match`, `settled`) runs them
 * all; one that did not (`timeout`, `failing`, `notified`) runs only those
 * Bash reads as read-only — the log is what the model wants then — and an
 * aborted one runs none.
 *
 * While it polls, a wait reports what it last read once a second: the TUI shows
 * the last line under "Waiting for …" (liveCall.ts), so a wait of minutes
 * does not look stuck.
 */
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import React from 'react'
import { z } from 'zod/v4'
import { buildTool, type ToolDef, type ValidationResult } from 'src/tools/Tool.js'
import type { ToolCallProgress, ToolUseContext } from 'src/tools/Tool.js'
import { subscribeToCommandQueue } from 'src/agent/messageQueueManager.js'
import { drainThreadOf, hasMidTurnNotice } from 'src/agent/query/midTurnDrain.js'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { exec } from 'src/platform/shell/Shell.js'
import type { PermissionDecision } from 'src/shared/types/permissions.js'
import type { WaitProgress } from 'src/shared/types/tools.js'
import {
  bashToolHasPermission,
  commandHasAnyCd,
} from 'src/tools/BashTool/bashPermissions.js'
import { checkReadOnlyConstraints } from 'src/tools/BashTool/readOnlyValidation.js'
import {
  foldThenPermission,
  formatThen,
  resolveThen,
  runThen,
  takeThenSkipNote,
  thenClassifierInput,
  type ThenOutcome,
} from 'src/tools/shared/editThen/editThen.js'
import {
  isEditThenEnabled,
  MAX_THEN_COMMANDS,
  thenCommands,
  thenLabel,
  thenRunSchema,
  thenSchemaFields,
  type ThenRun,
} from 'src/tools/shared/editThen/editThenShape.js'
import { semanticNumber } from 'src/tools/shared/semanticNumber.js'
import { maxTimeoutS, STATED_MAX_TIMEOUT_S } from 'src/tools/WaitForTool/limits.js'
import { shellCommandOf } from 'src/tools/WaitForTool/shellCommand.js'
import { WAITFOR_TOOL_NAME } from 'src/tools/WaitForTool/toolName.js'
import { compileUntil, untilMatches } from 'src/tools/WaitForTool/untilPattern.js'
import { renderToolUseProgressMessage, renderWaitResult } from 'src/tools/WaitForTool/UI.js'
import { waitObject } from 'src/tools/WaitForTool/waitObject.js'
import { lastLineOf } from 'src/shared/text/lastLine.js'

const DEFAULT_SETTLE_S = 3
const DEFAULT_INTERVAL_S = 1
const MIN_INTERVAL_S = 0.2
const DEFAULT_TIMEOUT_S = 120
// Below this much remaining budget a poll is not started (see the loop).
const MIN_POLL_BUDGET_MS = 250
// ShellCommand's exit code for a command it killed on its own timeout.
const EXIT_SIGTERM = 143
// What the TUI redraws at, whatever the poll interval.
const TICK_MS = 1000
// Polls in a row that must fail the same way before the wait gives up.
const FAILING_POLLS = 3
// Errors no later poll can fix: a jq filter that does not compile or does not
// fit the data's shape (gojq's wording under `gh --jq`, jq's own), a shell
// syntax error, a missing binary, a flag or subcommand the CLI does not have.
// Never a refused connection, a missing file or a type error whose subject is
// `null (null)` — the server may come up, the log may appear, the field may be
// filled in: `.conclusion | test("success")` on a run still going says
// `null (null) cannot be matched` (jq) or `cannot be applied to: null (null)`
// (gojq). jq's `startswith() requires string inputs` is left out: it reads
// the same for a null and for a wrong type, so it cannot say which it is.
const PERMANENT_FAILURE_RE =
  /\bcompile error\b|\bcannot be applied to: (?!null \(null\))|(?<!null \(null\) )\bcannot be matched, as it is not a string\b|\bcannot iterate over (?!null\b)|\bcannot index\b|\bsyntax error near unexpected token\b|\bcommand not found\b|\bunknown flag\b|\bunknown command\b/i

export const WAITFOR_THEN_ENV = 'CLAUDIN_WAITFOR_THEN'

/** `then` on WaitFor: on unless `=0`. Read when the schema and the call form are built. */
function isWaitForThenEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env[WAITFOR_THEN_ENV])
}

const CALL_FORM = `${WAITFOR_TOOL_NAME}({"command": "<command>", "until": "<regex>", "timeout_s": <seconds, max ${STATED_MAX_TIMEOUT_S}>, "description": "<what you wait for, 3-5 words>"})`
// A call made from the listing carries no schema, so `then` is shown or unknown.
const CALL_FORM_WITH_THEN = `${WAITFOR_TOOL_NAME}({"command": "<command>", "until": "<regex>", "description": "<what you wait for, 3-5 words>", "then": ["<command to run once the wait ends>"]})`

const THEN_DESCRIPTION = `Up to ${MAX_THEN_COMMANDS} shell commands to run once the wait ends — the tail of the log it watched, say. After a match or a settle they all run; after a timeout, a failing poll or a notice, only those that only read. They run in order and stop at the first that fails, and their output comes back in this result, so they need no call of their own.`

const inputSchema = lazySchema(() =>
  z.strictObject({
    command: z
      .string()
      .describe('The shell command to run on every poll, e.g. `tmux capture-pane -t s -p` or `cat /tmp/task.out`'),
    until: z
      .string()
      .optional()
      .describe(
        'Regex; return as soon as the output matches it. `^` and `$` match at line breaks, except in a pattern with a lookaround. Preferred over settling.',
      ),
    settle_s: z
      .number()
      .min(0)
      .optional()
      .describe(`Without \`until\`: return once the output has been identical for this many seconds (default ${DEFAULT_SETTLE_S})`),
    interval_s: z
      .number()
      .min(MIN_INTERVAL_S)
      .optional()
      .describe(`Seconds between polls (default ${DEFAULT_INTERVAL_S})`),
    // The call form below shows timeout_s, and a call made from it carries no
    // schema, so a quoted "900" has to pass too.
    timeout_s: semanticNumber(z.number().min(1).max(STATED_MAX_TIMEOUT_S).optional()).describe(
      `Give up after this many seconds and return the last output (default ${DEFAULT_TIMEOUT_S}, max ${STATED_MAX_TIMEOUT_S})`,
    ),
    setup: z
      .string()
      .optional()
      .describe('Command run ONCE before polling starts, e.g. `tmux send-keys -t s Enter`'),
    description: z
      .string()
      .describe('What you are waiting for, in 3 to 5 words, as it reads after "Waiting for": `CI on PR 436`, `the audit agent`.'),
    ...thenSchemaFields(isWaitForThenEnabled(), THEN_DESCRIPTION),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    output: z.string().describe('The last polled output (stdout, then stderr)'),
    matched: z.boolean().describe('Whether `until` matched'),
    reason: z
      .enum(['match', 'settled', 'timeout', 'aborted', 'notified', 'failing'])
      .describe('Why polling stopped'),
    elapsedMs: z.number(),
    polls: z.number(),
    // Optional: a result saved before it existed must still parse on resume.
    exitCode: z.number().optional().describe("The last poll's exit code"),
    then: z.array(thenRunSchema()).optional().describe('The `then` commands and what they printed'),
    thenNote: z.string().optional().describe('Why the `then` commands did not run'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
type Output = z.infer<OutputSchema>

/** Resolves after `ms`, on abort, or as soon as the queue gives `hasNotice` one. */
function delay(ms: number, signal: AbortSignal, hasNotice: () => boolean): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    const unsubscribe = subscribeToCommandQueue(() => {
      if (hasNotice()) done()
    })
    function done(): void {
      clearTimeout(timer)
      unsubscribe()
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

async function runOnce(
  command: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ text: string; timedOut: boolean; code: number }> {
  const shell = await exec(command, signal, 'bash', { timeout: timeoutMs })
  const result = await shell.result
  const stderr = result.stderr.trim()
  return {
    text: stderr ? `${result.stdout}\n${stderr}` : result.stdout,
    // A poll ShellCommand killed for its timeout comes back as exit 143
    // (SIGTERM) with a "Command timed out" line prepended to stderr — not as
    // `interrupted`. A script's own exit 143 gets no such line (S2), but this
    // check reads only the code, so it is flagged timed out here too.
    timedOut: result.code === EXIT_SIGTERM,
    code: result.code,
  }
}

/**
 * Whether a failed poll's output names an error no later poll can fix, on
 * its first or last line: a command that rejects its arguments says so first
 * (cobra prints its usage after), one that dies on it says so last (jq sums
 * up with `1 compile error`). Stdout and stderr share one file, so a line in
 * between is the log the poll prints, whose program may still finish.
 */
function isPermanentFailure(text: string): boolean {
  const lines = text.split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) return false
  return PERMANENT_FAILURE_RE.test(lines[0]!) || PERMANENT_FAILURE_RE.test(lines[lines.length - 1]!)
}

function formatStatus(output: Output): string {
  const secs = (output.elapsedMs / 1000).toFixed(1)
  const exited = output.exitCode ? `, last poll exited ${output.exitCode}` : ''
  return `[${WAITFOR_TOOL_NAME}: ${output.reason} after ${secs}s, ${output.polls} poll${output.polls === 1 ? '' : 's'}${exited}]`
}

/** Bash's own read-only verdict on one command. */
function readsOnly(command: string): boolean {
  return checkReadOnlyConstraints({ command }, commandHasAnyCd(command)).behavior === 'allow'
}

/**
 * Bash's own read-only verdict over that command and its `then`, so a wait on a
 * task's output file runs in plan mode, and beside other tools, exactly where
 * the same `tail` through Bash would.
 */
function writesNothing(input: { command: string; setup?: string; then?: readonly string[] | null }): boolean {
  return readsOnly(shellCommandOf(input)) && thenCommands(input.then).every(readsOnly)
}

/**
 * The `then` commands once the wait has ended for `reason`: all of them after
 * a `match` or a settle, none after an abort, and otherwise only those that
 * read, each other one listed as not run with the reason.
 */
async function runAfterWait(
  commands: readonly string[],
  reason: Output['reason'],
  context: ToolUseContext,
): Promise<ThenOutcome | undefined> {
  if (commands.length === 0 || reason === 'aborted') return undefined
  if (reason === 'match' || reason === 'settled') return runThen(commands, context)
  const reads = (command: string, index: number) => index < MAX_THEN_COMMANDS && readsOnly(command)
  const outcome: ThenOutcome =
    commands.some(reads)
      ? await runThen(commands.filter(reads), context)
      : { runs: [], messages: [], stopsTurn: false }
  const ranReads = outcome.runs.values()
  const runs: ThenRun[] = commands.map((command, index) =>
    reads(command, index)
      ? ranReads.next().value!
      : index < MAX_THEN_COMMANDS
        ? { command, ran: false, exitCode: null, output: '', notRun: `the wait ended on ${reason}, and only commands that read run then` }
        : { command, ran: false, exitCode: null, output: '', overLimit: true },
  )
  return { ...outcome, runs }
}

export const WaitForTool = buildTool({
  name: WAITFOR_TOOL_NAME,
  searchHint: 'wait until a command output matches or settles',
  callForm: isWaitForThenEnabled() && isEditThenEnabled() ? [CALL_FORM, CALL_FORM_WITH_THEN] : CALL_FORM,
  clearableResult: true,
  // Room for the three `then` commands, each whole up to the Bash filter's ONE_CUT_ABOVE_CHARS.
  maxResultSizeChars: 50_000,

  isConcurrencySafe(input) {
    return writesNothing(input)
  },

  isReadOnly(input) {
    return writesNothing(input)
  },

  toAutoClassifierInput(input) {
    return thenClassifierInput(shellCommandOf(input), thenCommands(input.then))
  },

  // Every `if` condition on a WaitFor hook matches, covering both the setup and
  // the poll command. The per-subcommand matcher this used to build needed argv
  // from parseForSecurity, which has answered parse-unavailable in every shipped
  // bundle, so the permissive arm is the only one that has ever run. It is also
  // the fail-safe direction — matching.ts treats a MISSING matcher as "no
  // match", so the method has to stay and return true rather than be removed.
  async preparePermissionMatcher(_input) {
    return (_pattern: string) => true
  },

  async resolveInput(input, context) {
    return { ok: true, input: await resolveThen(input, context, WAITFOR_TOOL_NAME) }
  },

  async checkPermissions(input, context) {
    // Delegate to the bash permission system — both the setup and the poll
    // are shell commands, so the same rules apply to their conjunction.
    const bashDecision = await bashToolHasPermission({ command: shellCommandOf(input) }, context)
    const commands = thenCommands(input.then)
    // Bash's verdict, never its `updatedInput`: that is Bash-shaped
    // (`{ command }`) and the harness applies it verbatim, which dropped
    // until/settle_s/interval_s/timeout_s and folded `setup` into every poll.
    const decision = bashDecision.behavior === 'allow' ? { behavior: 'allow' as const, updatedInput: input } : bashDecision
    if (commands.length === 0) return decision
    // The fold takes a passthrough for the ask it is.
    const asked: PermissionDecision = decision.behavior === 'passthrough' ? { ...decision, behavior: 'ask' } : decision
    return foldThenPermission(input, commands, asked, context)
  },

  async validateInput(input): Promise<ValidationResult> {
    if (input.until !== undefined) {
      try {
        compileUntil(input.until)
      } catch (e) {
        return {
          result: false,
          message: `Invalid \`until\` regex: ${e instanceof Error ? e.message : String(e)}`,
          errorCode: 1,
        }
      }
    }
    return { result: true }
  },

  async description(input) {
    return input.description || 'Wait for command output'
  },

  async prompt() {
    return `Run a shell command repeatedly until its output matches a regex (\`until\`), stops changing for \`settle_s\` seconds, or \`timeout_s\` elapses — then return the final output once. Use it instead of \`sleep N && check\` polling loops (a tmux pane, a task output file, a health endpoint, a build log): one call replaces every poll turn. Prefer \`until\` over settling whenever you know what you are waiting for. \`setup\` runs once before the first poll (e.g. sending keys to tmux). A wait ends early (\`failing\`) when the command keeps failing with an error waiting cannot fix — a jq filter that does not compile, a missing command, an unknown flag.`
  },

  get inputSchema(): InputSchema {
    return inputSchema()
  },

  get outputSchema(): OutputSchema {
    return outputSchema()
  },

  userFacingName() {
    // The wire name stays `WaitFor` (the redirect and the prompt name it); the
    // header reads better as the bare verb, like Grep → "Search".
    return 'Wait'
  },

  getToolUseSummary(input) {
    if (!input?.description) {
      return input?.command ?? null
    }
    return input.description
  },

  getActivityDescription(input) {
    return `Waiting ${waitObject(input?.description)}`
  },

  renderToolUseMessage(
    input: Partial<z.infer<InputSchema>>,
  ): React.ReactNode {
    const cmd = input.command ?? ''
    const desc = input.description ?? ''
    const cond = input.until ? ` until /${input.until}/` : ''
    const then = thenLabel(input.then)
    if (desc && cmd) {
      return `${desc}: ${cmd}${cond}${then}`
    }
    return `${cmd || desc}${cond}${then}`
  },

  renderToolUseProgressMessage,
  renderToolResultMessage(output: Output, _progress, { verbose }): React.ReactNode {
    return renderWaitResult(formatStatus(output), output.then, verbose)
  },

  mapToolResultToToolResultBlockParam(
    output: Output,
    toolUseID: string,
  ): ToolResultBlockParam {
    const body = output.output.trimEnd()
    const tail = formatThen(output.then, output.thenNote)
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: `${body ? `${body}\n${formatStatus(output)}` : formatStatus(output)}${tail}`,
    }
  },

  async call(
    input,
    toolUseContext,
    _canUseTool?,
    _parentMessage?,
    onProgress?: ToolCallProgress<WaitProgress>,
  ) {
    const { command, until, setup } = input
    const settleMs = (input.settle_s ?? DEFAULT_SETTLE_S) * 1000
    const intervalMs = (input.interval_s ?? DEFAULT_INTERVAL_S) * 1000
    // The cap holds for the default too, so a cap set below it still caps.
    const timeoutMs = Math.min(input.timeout_s ?? DEFAULT_TIMEOUT_S, maxTimeoutS()) * 1000
    const signal = toolUseContext.abortController.signal
    // Validated in validateInput; compiled once here.
    const untilRe = until === undefined ? null : compileUntil(until)

    const startedAt = Date.now()
    const remaining = () => timeoutMs - (Date.now() - startedAt)
    // A notice for this thread ends the wait, checked before the first poll and
    // after each one; one that arrives during a pause cuts it short for one
    // more poll, which may still match `until`.
    const thread = drainThreadOf(toolUseContext.agentId)
    const hasNotice = () => hasMidTurnNotice(thread, toolUseContext.getAppState)

    if (setup) {
      await runOnce(setup, signal, Math.max(1000, remaining()))
    }

    let lastTickAt = 0
    function tick(text: string): void {
      const now = Date.now()
      if (!onProgress || now - lastTickAt < TICK_MS) return
      lastTickAt = now
      onProgress({
        toolUseID: `wait-progress-${now}`,
        data: {
          type: 'wait_progress',
          elapsedTimeSeconds: Math.floor((now - startedAt) / 1000),
          lastLine: lastLineOf(text),
        },
      })
    }

    // The first poll can block for as long as the wait: say it began before it does.
    tick('')

    let output = ''
    let polls = 0
    let stableSince = startedAt
    // The first poll could block for the whole budget.
    let reason: Output['reason'] = hasNotice() ? 'notified' : 'timeout'
    let matched = false
    let exitCode: number | undefined
    // Consecutive polls that failed with the same permanent error.
    let failingPolls = 0

    while (reason !== 'notified' && !signal.aborted) {
      const budget = remaining()
      // A poll launched with a sliver of budget is killed by exec's own
      // timeout and would answer "Command timed out after 0.0s" in place of
      // the last real capture — stop polling instead and return what we had.
      if (budget < MIN_POLL_BUDGET_MS) break
      const poll = await runOnce(command, signal, budget)
      polls++
      if (poll.timedOut && polls > 1) break
      exitCode = poll.code
      const next = poll.text
      const now = Date.now()
      if (untilRe) {
        if (untilMatches(untilRe, next)) {
          output = next
          matched = true
          reason = 'match'
          break
        }
      }
      // `output` still holds the previous poll's text here. A poll ShellCommand
      // killed for its timeout needs no exclusion: ShellCommand heads its text
      // with "Command timed out after …", which no later poll repeats, so the
      // count starts over. A script's own exit 143 carries no such line (S2)
      // and counts like any other failure.
      if (poll.code !== 0 && isPermanentFailure(next)) {
        failingPolls = failingPolls > 0 && next === output ? failingPolls + 1 : 1
      } else {
        failingPolls = 0
      }
      if (failingPolls >= FAILING_POLLS) {
        output = next
        reason = 'failing'
        break
      }
      if (!untilRe) {
        if (next !== output || polls === 1) stableSince = now
        else if (now - stableSince >= settleMs) {
          reason = 'settled'
          break
        }
      }
      output = next
      tick(output)
      if (hasNotice()) {
        reason = 'notified'
        break
      }
      if (remaining() <= 0) break
      await delay(Math.min(intervalMs, Math.max(0, remaining())), signal, hasNotice)
    }
    if (signal.aborted && !matched && reason !== 'settled') reason = 'aborted'

    // CLAUDIN_WAITFOR_THEN: what to do with what the wait was for rides this call.
    const chained = await runAfterWait(thenCommands(input.then), reason, toolUseContext)
    const thenNote = takeThenSkipNote(toolUseContext)

    return {
      data: {
        output,
        matched,
        reason,
        elapsedMs: Date.now() - startedAt,
        polls,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(chained && { then: chained.runs }),
        ...(thenNote && { thenNote }),
      },
      ...(chained && chained.messages.length > 0 && { newMessages: chained.messages }),
    }
  },
} satisfies ToolDef<InputSchema, Output, WaitProgress>)
