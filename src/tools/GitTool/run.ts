import {
  applyBashFilterToStdout,
  planBashFilter,
} from 'src/tools/shared/outputFilter/Bash/index.js'
import { stripOutputMarkers } from 'src/tools/shared/outputFilter/Bash/markers.js'
import { SIGPIPE_EXIT } from 'src/platform/bash/bashPipeCommand.js'
import { exec, type ExecResult } from 'src/platform/shell/Shell.js'
import { sleep } from 'src/shared/sleep.js'
import { quote } from 'src/platform/bash/shellQuote.js'
import { formatDuration } from 'src/shared/text/format.js'
import { GIT_NO_PROMPT_ENV } from 'src/vcs/git/noPromptEnv.js'
import { logError } from 'src/shared/log.js'
import { readFullShellOutput } from 'src/platform/shell/fullOutput.js'
import { TaskOutput } from 'src/agent/tasks/TaskOutput.js'
import { trimShellStdout } from 'src/tools/shellToolResultMappers.js'
import { trackGitOperations } from 'src/tools/shared/gitOperationTracking.js'
import { setAsideHealerOnlyRuleMap } from 'src/memory/instructions/ruleMapAutoSync.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { summarizeGitOutput } from 'src/tools/GitTool/budget.js'
import { applyGitDelta } from 'src/tools/GitTool/delta.js'
import { oneLineCommand } from 'src/tools/GitTool/display.js'
import {
  blockedByUncommittedChanges,
  diagnoseGitFailure,
  filesGitWouldOverwrite,
  filterNoMatchAnswer,
  isEnvironmentalFailure,
  readOnlyAnswer,
  reportsNoChecksYet,
} from 'src/tools/GitTool/errors.js'
import {
  ghCommandPair,
  inPlaceGitSubcommandOf,
  parseGitCommand,
} from 'src/tools/GitTool/grammar.js'
import { isReadOnlyGitCommand } from 'src/tools/GitTool/readOnly.js'
import { formatThen } from 'src/tools/shared/editThen/editThen.js'
import { runFailed, type ThenRun } from 'src/tools/shared/editThen/editThenShape.js'
import type {
  GitBatchResult,
  GitCommandOutcome,
  GitProgress,
  GitStall,
} from 'src/tools/GitTool/types.js'

/**
 * Sequential batch execution.
 *
 * Runs through `exec()` — the same primitive BashTool uses — rather than
 * `runShellCommand`, which would drag in ~400 lines of backgrounding
 * lifecycle the Git tool has no use for. Going through `exec()` is what
 * inherits cwd resolution via `pwd()`, the abort wiring and the timeout, so a
 * sub-agent working in a worktree commits in ITS tree and not the main
 * checkout.
 *
 * Sequential, never parallel: `git status` refreshes `.git/index`, so
 * concurrent commands contend on the index lock.
 *
 * The child gets `GIT_NO_PROMPT_ENV` on top of the shell's own environment, so
 * a command that would ask for a credential fails instead of blocking on
 * /dev/tty. The forms that read from stdin or an editor never get this far —
 * `grammar.ts` declines them at validate time.
 */

/** Per-command wall ceiling for an ordinary git command. */
export const DEFAULT_TIMEOUT_MS = 120_000
/**
 * A watch (`gh run watch`, `gh pr checks --watch`) polls until CI finishes, so
 * the ordinary ceiling would kill nearly every one of them a couple of minutes
 * in. Ten minutes covers a normal CI run; past that the model gets a stall
 * report and can re-run, which is cheaper than pretending it can wait forever.
 */
export const WATCH_DEFAULT_TIMEOUT_MS = 600_000
/**
 * A watch that has written NOTHING for this long is wedged rather than
 * working: both watch commands print a full block every refresh, at 3s and 10s
 * intervals respectively. Ordinary commands get no watchdog — `git push` is
 * legitimately silent for a long time.
 */
const WATCH_IDLE_TIMEOUT_MS = 120_000
/** SIGTERM comes back with `interrupted` FALSE — that flag is only set for SIGKILL. */
const SIGTERM_EXIT = 143
/** Documented by `gh pr checks`: it finished a pass, the checks are pending. */
const GH_CHECKS_PENDING_EXIT = 8
/**
 * `gh pr checks --watch` right after a push exits 1 with "no checks reported":
 * GitHub has not registered the workflow runs yet, so the watch has nothing to
 * wait on. It is asked again every `NO_CHECKS_RETRY_MS` for up to
 * `NO_CHECKS_GRACE_MS`; checks usually register within seconds, and a branch
 * with no workflow at all still comes back in a minute and a half.
 */
const NO_CHECKS_GRACE_MS = 90_000
const NO_CHECKS_RETRY_MS = 10_000

/** Prepended to a command's output when `runSettingAsideRuleMap` put the map back. */
export const RULE_MAP_SET_ASIDE_NOTE =
  'The navigation-map sync had refreshed only the counts in `.claudin/rules/search-strategy.md`, which is what git refused over. That refresh was put back and the command ran again; the map is redrawn at the end of the turn.'

/**
 * The commands a dirty-tree refusal stops before they change anything, so a
 * second run repeats nothing. A cherry-pick, revert or am of several commits
 * can apply one and be refused on the next, and is left alone.
 */
const SET_ASIDE_SUBCOMMANDS = new Set(['pull', 'switch', 'checkout', 'merge', 'rebase'])

export type RunGitBatchOptions = {
  commands: readonly string[]
  /**
   * Another checkout to run in. `exec()` has no cwd option — it inherits the
   * session's `pwd()` and moves it after a foreground command — so the
   * command is prefixed with `cd <cwd> &&` and run with `preventCwdChanges`,
   * which leaves the session where it was.
   */
  cwd?: string
  abortSignal: AbortSignal
  /**
   * Explicit per-command ceiling. Absent means the default for the command's
   * shape, which is not one number — see `WATCH_DEFAULT_TIMEOUT_MS`.
   */
  timeoutMs?: number
  /**
   * `full: true` on the tool input means the whole body: it opts out of the
   * delta lane, out of the summarizers, AND out of the Bash filter's command
   * rewrites, so the command runs as written. Without that last part
   * `full: true` on `git log` would still return the `--oneline` rewrite
   * capped at 50 lines, which is not what the flag says.
   */
  full?: boolean
  /**
   * The `tool_use_id` this batch's result will be delivered under. The delta
   * lane needs it to ask whether the body it wants to elide is still visible
   * to the model; absent, the lane declines and returns everything.
   */
  toolUseId?: string
  /** TUI-only; see `GitProgress`. */
  onProgress?: (progress: GitProgress) => void
  /**
   * Overrides `WATCH_IDLE_TIMEOUT_MS`. Not on the tool's input schema — the
   * model has no use for it and the two minutes are not a judgement call — but
   * a test cannot wait two minutes to prove the watchdog fires.
   */
  idleTimeoutMs?: number
  /** Override `NO_CHECKS_GRACE_MS` / `NO_CHECKS_RETRY_MS`, for the same reason. */
  noChecksGraceMs?: number
  noChecksRetryMs?: number
  /**
   * The project root whose navigation map may be set aside when it alone
   * blocks a command (`runSettingAsideRuleMap`). `GitTool.ts` passes the
   * session's project root when the batch runs in the session's own
   * checkout; absent, nothing is set aside.
   */
  ruleMapRoot?: string
}

/**
 * Run the summarizers over the filtered output.
 *
 * The filter wraps its result in `<bash-output-filtered …>` markers, glued to
 * the first line, and every summarizer here parses a line-anchored format. That
 * one line was enough to make a wide diff lose its FIRST file from the stat
 * table, silently — a stat table that lies is worse than no summary. So parse
 * the bare body.
 *
 * When the summarizer declines, the marker-wrapped text is what goes back, not
 * the bare body: the markers are how the model learns the filter already
 * trimmed this output, and dropping them would invite a `| head` on top.
 */
function budgetFilteredOutput(command: string, filtered: string): string {
  const body = stripOutputMarkers(filtered)
  const summarized = summarizeGitOutput(command, body)
  return summarized === body ? filtered : summarized
}

type CommandRun = {
  /** Git's own status when it failed behind a filter (`gitExitCode`). */
  code: number
  /**
   * The non-zero `code` is the last filter's: git itself exited 0, or was
   * cut off by a filter that had read enough (`gitExitCode`).
   */
  byFilter: boolean
  interrupted: boolean
  /** Filtered later; this is the raw text the command produced. */
  text: string
  ranMs: number
  stall: GitStall | null
}

/**
 * The status to judge a run by: git's own, the first of its pipeline's, when
 * a filter follows it and git failed. Nothing sets pipefail, so `git show
 * HEAD:nope.txt | head -5` exited with head's 0 and its `fatal:` line came
 * back as a read (census 12-18: 6 `git … | filter` calls with a `fatal:`
 * line and no error, in Bash). A SIGPIPE is git cut off by a filter that had
 * read enough. With git at 0, the last filter's own status stands, and
 * `byFilter` says so.
 */
function gitExitCode(result: ExecResult): { code: number; byFilter: boolean } {
  const statuses = result.pipeStatus
  if (statuses === undefined || statuses.length < 2) return { code: result.code, byFilter: false }
  const git = statuses[0]!
  if (git !== 0 && git !== SIGPIPE_EXIT) return { code: git, byFilter: false }
  return { code: result.code, byFilter: result.code !== 0 }
}

/**
 * Run one command, with a live tick and — for a watch — an idle watchdog.
 *
 * Both ride `ExecOptions.onProgress`, which the shared `TaskOutput` poller
 * drives once a second. Two things have to be true for a tick to arrive and
 * neither is automatic: the callback must be passed to `exec` (that is what
 * registers the task) and `startPolling` must be called. The interval is
 * `unref()`d, so this works headless and with the tool block collapsed.
 *
 * `onProgress` and not `onStdout` (`Shell.ts:170`): the latter pipes stdout
 * instead of writing the file, which would break `readFullShellOutput`.
 */
async function runOneCommand(params: {
  effectiveCommand: string
  watch: boolean
  timeoutMs: number
  idleTimeoutMs: number
  abortSignal: AbortSignal
  preventCwdChanges: boolean
  onTick?: (elapsedMs: number, silentMs: number) => void
}): Promise<CommandRun> {
  const { effectiveCommand, watch, timeoutMs, idleTimeoutMs, abortSignal, preventCwdChanges, onTick } = params

  // A second controller, so the watchdog can stop the command without touching
  // the caller's signal: an abort of OURS is a stall report, an abort of THEIRS
  // is an interruption, and the two must stay distinguishable downstream.
  const internal = new AbortController()
  const forwardAbort = () => internal.abort()
  if (abortSignal.aborted) internal.abort()
  else abortSignal.addEventListener('abort', forwardAbort, { once: true })

  const startedAt = Date.now()
  let lastBytes = -1
  let lastChangeAt = startedAt
  let idleStall: { silentMs: number } | null = null
  // Captured so the `finally` can stop the poller even when `exec` throws after
  // the task was registered.
  let taskId: string | null = null

  try {
    // Fires ~1s apart, and fires even when the file has not grown — that empty
    // tick is what lets a silent command be noticed at all.
    const tick = (_lastLines: string, _all: string, _lines: number, totalBytes: number) => {
      const now = Date.now()
      if (totalBytes !== lastBytes) {
        lastBytes = totalBytes
        lastChangeAt = now
      }
      const silentMs = now - lastChangeAt
      if (watch && silentMs >= idleTimeoutMs) {
        idleStall = { silentMs }
        internal.abort()
        return
      }
      onTick?.(now - startedAt, silentMs)
    }

    const shellCommand = await exec(effectiveCommand, internal.signal, 'bash', {
      // A credential prompt opens /dev/tty and blocks until the timeout;
      // GIT_NO_PROMPT_ENV makes `git push` to an unauthenticated remote fail
      // in milliseconds with a message instead.
      timeout: timeoutMs,
      env: GIT_NO_PROMPT_ENV,
      onProgress: tick,
      preventCwdChanges,
    })

    taskId = shellCommand.taskOutput.taskId
    TaskOutput.startPolling(taskId)

    const result = await shellCommand.result
    const { code, byFilter } = gitExitCode(result)
    const ranMs = Date.now() - startedAt
    // `result.stdout` keeps only the first BASH_MAX_OUTPUT_LENGTH chars (30k)
    // of a run and leaves the rest in its output file. Reading it cut 68
    // results since 2026-09-01 mid-line, 66 of them `full: true` diffs, and
    // fed the summarizers a diff they then miscounted; a watch's answer is
    // the LAST block it wrote. Past Git's own result line, storage pages it.
    const text = await readFullShellOutput(result)

    if (idleStall) {
      return {
        code,
        byFilter,
        interrupted: false,
        text,
        ranMs,
        stall: {
          reason: 'idle',
          ranMs,
          silentMs: (idleStall as { silentMs: number }).silentMs,
        },
      }
    }
    // Only for a watch: an ordinary command that hit the ceiling really did
    // fail to do its job, and `errors.ts` explains the 143.
    if (watch && code === SIGTERM_EXIT && !result.interrupted) {
      return {
        code,
        byFilter,
        interrupted: false,
        text,
        ranMs,
        stall: { reason: 'ceiling', ranMs, silentMs: 0 },
      }
    }
    return { code, byFilter, interrupted: result.interrupted, text, ranMs, stall: null }
  } finally {
    if (taskId) TaskOutput.stopPolling(taskId)
    abortSignal.removeEventListener('abort', forwardAbort)
  }
}

/**
 * `gh pr checks` exits 8 when it ends a pass with checks still pending. That is
 * not a failure of the command, and routing it into the error lane made the
 * most common CI read come back marked `is_error` with a diagnosis attached.
 * It applies with or without `--watch`: a plain `gh pr checks` on a PR whose CI
 * is still running exits 8 too.
 */
function pendingChecksStall(command: string, code: number, ranMs: number): GitStall | null {
  if (code !== GH_CHECKS_PENDING_EXIT) return null
  if (ghCommandPair(command) !== 'pr checks') return null
  return { reason: 'pending', ranMs, silentMs: 0 }
}

/**
 * Run a `gh pr checks` watch, asking again while it finds no checks yet, until
 * they appear, the grace runs out, or the caller aborts. The retries spend the
 * watch's own timeout, never more, and an abort during the wait reports as
 * one, not as the last "no checks" answer.
 */
async function runWaitingForChecks(
  params: Parameters<typeof runOneCommand>[0],
  graceMs: number,
  retryMs: number,
): Promise<CommandRun> {
  const startedAt = Date.now()
  let run = await runOneCommand(params)
  while (
    run.code === 1 &&
    reportsNoChecksYet(run.text) &&
    Date.now() - startedAt + retryMs < Math.min(graceMs, params.timeoutMs)
  ) {
    await sleep(retryMs, params.abortSignal)
    if (params.abortSignal.aborted) return { ...run, interrupted: true }
    run = await runOneCommand({ ...params, timeoutMs: params.timeoutMs - (Date.now() - startedAt) })
  }
  return run
}

/**
 * Run a command, and when git refuses it only because the navigation map's
 * own heal left the tree dirty, put the heal back and run it once more
 * (`setAsideHealerOnlyRuleMap` decides; anything else dirty leaves the
 * refusal as it was). Only for a command in `SET_ASIDE_SUBCOMMANDS` that acts
 * on the cwd's repository, and only when the files git names, if it names
 * any, are the map: then the first run changed nothing, and running again is
 * the command the model asked for.
 */
async function runSettingAsideRuleMap(
  params: Parameters<typeof runOneCommand>[0],
  command: string,
  ruleMapRoot: string,
): Promise<{ run: CommandRun; setAside: boolean }> {
  const run = await runOneCommand(params)
  if (run.code === 0 || run.interrupted || run.stall || !blockedByUncommittedChanges(run.text)) {
    return { run, setAside: false }
  }
  if (!SET_ASIDE_SUBCOMMANDS.has(inPlaceGitSubcommandOf(command) ?? '')) return { run, setAside: false }
  const setAside = await setAsideHealerOnlyRuleMap(ruleMapRoot, getCwd(), filesGitWouldOverwrite(run.text))
  if (!setAside) return { run, setAside: false }
  return { run: await runOneCommand(params), setAside: true }
}

/**
 * Whether a failed command stops the rest of its batch. `&&` semantics are what
 * the model meant by a burst — running `git commit` after `git add` failed is
 * worse than stopping — but when the failed command and everything after it
 * are reads, nothing can go wrong by going on, and stopping only withholds
 * answers: `git rev-parse @{u}` on a branch never pushed cost the rest of a
 * pre-PR read four times in the 2026-10-05..11 census. An abort still stops
 * it, and so does an environmental failure, which the rest would repeat.
 */
function failureStopsBatch(
  commandsFromHere: readonly string[],
  cwd: string | undefined,
  run: CommandRun,
  output: string,
): boolean {
  return (
    run.interrupted ||
    !commandsFromHere.every(command => isReadOnlyGitCommand(command, cwd)) ||
    isEnvironmentalFailure(commandsFromHere[0] ?? '', run.code, output)
  )
}

export async function runGitBatch(
  opts: RunGitBatchOptions,
): Promise<GitBatchResult> {
  const outcomes: GitCommandOutcome[] = []
  const full = opts.full === true

  for (const [index, command] of opts.commands.entries()) {
    const parsed = parseGitCommand(command)
    // Fail-closed the other way: an unparsed command is not treated as a watch.
    const watch = parsed.ok && parsed.watch
    // Past a filter other than a head/tail trim, the output is the shape the
    // model asked for — a grep of a diff is no longer a diff the budget could
    // parse — so it comes back as printed, like `full: true`.
    const raw = parsed.ok && parsed.raw
    // Tier B: keep the existing command-aware Bash filter, which already knows
    // how to strip git noise and rewrite `git log` → `git log --oneline`.
    // `callerBudgets`: everything below this line is GitTool budgeting the same
    // text — `budgetFilteredOutput` strips our marker and applies the diff/log
    // budget, and `applyGitDelta` elides against what a previous read produced.
    // The Bash filter's job here is noise removal only; a destructive cut would
    // be spent twice and would leave the delta lane diffing text it never made.
    const plan = planBashFilter(command, {
      allowRewrite: !full,
      callerBudgets: true,
    })
    const effectiveCommand =
      opts.cwd === undefined
        ? plan.effectiveCommand
        : `cd ${quote([opts.cwd])} && ${plan.effectiveCommand}`

    let outcome: GitCommandOutcome
    let stopsBatch = false
    try {
      const onProgress = opts.onProgress
      const params: Parameters<typeof runOneCommand>[0] = {
        effectiveCommand,
        watch,
        timeoutMs:
          opts.timeoutMs ?? (watch ? WATCH_DEFAULT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS),
        idleTimeoutMs: opts.idleTimeoutMs ?? WATCH_IDLE_TIMEOUT_MS,
        abortSignal: opts.abortSignal,
        preventCwdChanges: opts.cwd !== undefined,
        onTick: onProgress
          ? (elapsedMs, silentMs) =>
              onProgress({
                type: 'git_progress',
                command,
                index: index + 1,
                total: opts.commands.length,
                elapsedMs,
                silentMs,
              })
          : undefined,
      }
      let run: CommandRun
      let ruleMapSetAside = false
      if (watch && ghCommandPair(command) === 'pr checks') {
        run = await runWaitingForChecks(
          params,
          opts.noChecksGraceMs ?? NO_CHECKS_GRACE_MS,
          opts.noChecksRetryMs ?? NO_CHECKS_RETRY_MS,
        )
      } else if (opts.ruleMapRoot === undefined) {
        run = await runOneCommand(params)
      } else {
        ;({ run, setAside: ruleMapSetAside } = await runSettingAsideRuleMap(params, command, opts.ruleMapRoot))
      }
      const rawStdout = run.text
      const stall = run.stall ?? pendingChecksStall(command, run.code, run.ranMs)

      // Track BEFORE filtering: the tracker parses commit ids and PR urls out
      // of the raw text, which marker-wrapped or condensed output would hide.
      trackGitOperations(command, run.code, rawStdout)

      // A stall is the one way a non-zero exit is NOT an error: the command was
      // stopped mid-poll, or reported pending checks. Its output still goes
      // through the summarizer, which is what collapses the stack of refreshes.
      // A filter does not make one either: `run.code` is git's own status, and
      // a stripped trailing `| tail -N` reports it too, where Bash reports the
      // 0 the model's pipeline would have exited with — a git that failed is
      // an error with its diagnosis, with or without a filter (census 12-18).
      // With git at 0, a non-zero exit is the last filter's: a grep that
      // matched nothing answers, whatever git did in front of it.
      const answer =
        stall || run.interrupted || run.code === 0
          ? null
          : run.byFilter
            ? filterNoMatchAnswer(command, run.code)
            : isReadOnlyGitCommand(command, opts.cwd)
              ? readOnlyAnswer(command, run.code, rawStdout)
              : null
      const isError = !stall && answer === null && (run.code !== 0 || run.interrupted)
      const filtered = full
        ? rawStdout
        : applyBashFilterToStdout(rawStdout, isError, plan, run.code)
      // This branch IS the guarantee that errors are never budgeted and never
      // delta'd — both lanes are unreachable from a non-zero exit, an answer's
      // included.
      // `full` skips the summarizer but still goes THROUGH the delta lane,
      // which returns the body unchanged for a full run and is also where a
      // history-touching command drops the remembered baselines. Skipping it
      // would leave a stale diff baseline alive across a `full: true` commit.
      // A `raw` pipeline takes the same path.
      const rendered = isError
        ? diagnoseGitFailure(command, run.code, filtered)
        : answer !== null
          ? filtered
          : applyGitDelta(
              command,
              full || raw ? filtered : budgetFilteredOutput(command, filtered),
              { full: full || raw, toolUseId: opts.toolUseId, cwd: opts.cwd },
            )
      outcome = {
        command,
        effectiveCommand,
        exitCode: run.code,
        output: ruleMapSetAside ? `${RULE_MAP_SET_ASIDE_NOTE}\n\n${rendered}` : rendered,
        interrupted: run.interrupted,
        ...(stall ? { stall } : {}),
        ...(answer !== null ? { answer: answer.text } : {}),
      }
      // A stall is not a failure, so it never stops the rest: `["gh pr checks
      // --watch", "gh pr view"]` still delivers the second one.
      stopsBatch =
        (isError || answer?.stopsWrites === true) &&
        failureStopsBatch(opts.commands.slice(index), opts.cwd, run, filtered)
    } catch (e) {
      logError(`Git: exec failed for \`${command}\` — ${String(e)}`)
      return {
        outcomes,
        notRun: opts.commands.slice(index + 1).map(String),
        runError: e instanceof Error ? e.message : String(e),
      }
    }

    outcomes.push(outcome)

    if (stopsBatch) {
      return { outcomes, notRun: opts.commands.slice(index + 1).map(String) }
    }
  }

  return { outcomes, notRun: [] }
}

/**
 * The one line that explains a stopped-but-not-failed command. It has to name
 * the way forward, because this is where the model learns that re-running the
 * watch is what continues it — nothing in the tool description says so.
 */
function stallNote(stall: GitStall): string {
  const ran = formatDuration(stall.ranMs, { hideTrailingZeros: true })
  switch (stall.reason) {
    case 'ceiling':
      return `Still running after ${ran} — stopped at the timeout, nothing failed. Re-run to keep watching, or pass a larger \`timeout\`.`
    case 'idle':
      return `No new output for ${formatDuration(stall.silentMs, { hideTrailingZeros: true })} — stopped after ${ran}, nothing failed. Re-run to keep watching.`
    case 'pending':
      return 'The checks are still pending — that is what `gh` exit 8 means, not a failure. Re-run to keep watching.'
  }
}

/**
 * Fold a batch into the model-facing text.
 *
 * A single command renders exactly like a Bash result — bare output — so the
 * common case costs nothing extra. Only a real batch pays for `$ command`
 * headers, and only a failure pays for the exit-code and not-run lines.
 */
export function formatGitBatchResult(result: GitBatchResult): string {
  const sections: string[] = []
  // The checks first, as they ran, in the words `then` uses (editThen.ts).
  const checks = formatThen(result.checks, undefined).trimStart()
  if (checks) sections.push(checks)
  const multi = result.outcomes.length + result.notRun.length + (result.checks?.length ?? 0) > 1

  for (const outcome of result.outcomes) {
    const parts: string[] = []
    // One line, whatever the command carries: a commit body in the header
    // would make a three-command batch look like nine.
    if (multi) parts.push(`$ ${oneLineCommand(outcome.command)}`)
    const body = trimShellStdout(outcome.output)
    if (body) parts.push(body)
    if (outcome.stall) {
      parts.push(stallNote(outcome.stall))
    } else if (outcome.interrupted) {
      parts.push('<error>Command was aborted before completion</error>')
    } else if (outcome.answer !== undefined) {
      parts.push(outcome.answer)
    } else if (outcome.exitCode !== 0) {
      parts.push(`Exit code ${outcome.exitCode}`)
    }
    if (!body && outcome.exitCode === 0 && !outcome.stall && !multi) {
      // Bash renders an empty successful run as empty; keep that, but a batch
      // needs the header to stay meaningful.
      continue
    }
    sections.push(parts.join('\n'))
  }

  if (result.runError) {
    sections.push(`<error>${result.runError}</error>`)
  }

  if (result.notRun.length > 0) {
    const stopper = result.outcomes[result.outcomes.length - 1]
    // An answer stops the batch only when it holds back the writes behind it
    // (`stopsWrites`): a condition's "no", a red `gh pr checks`. Calling that
    // a failure would contradict the answer printed just above.
    const because = !stopper
      ? checksStop(result.checks)
      : stopper.answer !== undefined
        ? `the answer of \`${oneLineCommand(stopper.command)}\` holds back the writes after it`
        : `\`${oneLineCommand(stopper.command)}\` failed`
    sections.push(
      `Stopped because ${because} — not run: ${result.notRun
        .map(c => `\`${oneLineCommand(c)}\``)
        .join(', ')}.`,
    )
  }

  return sections.join('\n\n')
}

/** Why the checks left every git command unrun: the one that did not pass, or a hook. */
function checksStop(checks: readonly ThenRun[] | undefined): string {
  if (!checks?.length) return 'the run failed'
  const stopper = checks.find(runFailed)
  if (!stopper) return 'a hook stopped the turn'
  const check = `\`${oneLineCommand(stopper.command)}\``
  return stopper.blocked ? `a hook blocked the check ${check}` : `the check ${check} failed`
}

/** True when anything in the batch failed, aborted, or never ran. */
export function batchFailed(result: GitBatchResult): boolean {
  return (
    result.runError !== undefined ||
    result.notRun.length > 0 ||
    // A stalled watch exits non-zero (143, or 8 for pending checks) and is not
    // a failure; marking the result `is_error` for it would teach the model
    // that watching CI is something that goes wrong. Nor is an answer.
    result.outcomes.some(
      o => !o.stall && o.answer === undefined && (o.exitCode !== 0 || o.interrupted),
    )
  )
}
