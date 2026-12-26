import { LEFTOVER_NEW_LINE_RE, splitCommandWithOperators } from 'src/platform/bash/commands.js'
import { createOneShotMemo, MEMO_LIMIT } from 'src/tools/shared/redirect.js'
import { STATED_MAX_TIMEOUT_S } from 'src/tools/WaitForTool/limits.js'
import { WAITFOR_TOOL_NAME } from 'src/tools/WaitForTool/toolName.js'

/**
 * Bash → WaitFor redirect for the `sleep N` poll loop.
 *
 * The 2026-09-04..08 census counted 134 of 1,044 API calls spent on
 * `sleep N; tmux capture-pane …` / `sleep N; cat task.output` — one full
 * round-trip at 200k+ context per poll. BashTool already refused a LEADING
 * sleep, but the message pointed at Monitor/run_in_background, which don't
 * answer "wait until X shows up", so the model varied the pipeline and kept
 * polling. WaitFor does the polling internally and returns one result.
 *
 * As a refusal (`CLAUDIN_BASH_REDIRECT=refuse`) the lane is OFF unless
 * `CLAUDIN_ENABLE_WAITFOR_REDIRECT=1`. As advice — the default since
 * 2026-09-24, where the sleep runs and its result names the WaitFor call — it
 * is on, since a pointer after the fact walls nothing off;
 * `CLAUDIN_DISABLE_WAITFOR_REDIRECT=1` turns it off (BashTool/redirectLanes.ts).
 * Why the refusal stayed opt-in: the
 * 2026-09-09 A/B (`scripts/bench/ab/waitfor-adoption-ab.ts`, Sonnet 5, N=3)
 * never exercised it — Sonnet 5 reached for WaitFor unprompted in 12/12 runs,
 * so the refusal had nothing to redirect and its benefit is unmeasured. It
 * stays opt-in until a model that keeps polling with the tool present shows
 * up in a census (Opus 5 / Fable 5.1 were last week's pollers; the Opus 5
 * re-run hit the usage limit). With it off, BashTool's
 * sleep handling is byte-identical to before this module existed (leading
 * sleep only, Monitor message). The refusal is ONE-SHOT per command — an
 * identical resend runs — so a genuine sleep is never walled off.
 *
 * Only a TOP-LEVEL `sleep N` segment (integer N ≥ 2) with commands after it
 * counts as a poll. A sleep in a pipeline is not a segment of its own, and one
 * inside a loop, an `if`, a subshell or a function body is left alone: a retry
 * loop is one call already, and cut at its sleep it makes two halves no shell
 * runs. Until 2026-12-25 only a sleep right after the `do` was, and 156 of the
 * 193 notes of the 12-07..25 census suggested `"command":"done; …"`. Sub-2s
 * and fractional sleeps are pacing, not polling, and are not redirected either.
 */

export type SleepPoll = {
  secs: number
  /** Everything before the sleep, run once — `tmux send-keys …`. */
  setup: string
  /** Everything after the sleep — the check WaitFor should poll. */
  command: string
}

const SLEEP_SEGMENT_RE = /^sleep\s+(\d+)\s*$/
// Every such sleep in the RAW text, so pipes, redirections and quoting survive
// into the suggestion; the tokenized split says which of them is the poll.
const RAW_SLEEP_RE = /(?:^|&&|;|\|\|)\s*sleep\s+\d+\s*(?=&&|;)/g
const LEADING_OPERATOR_RE = /^(?:&&|;)\s*/
const SEQUENCE_OPERATORS: ReadonlySet<string> = new Set(['&&', ';', '||'])
const WHITESPACE_RE = /\s+/
/** What opens a compound command and what closes it, and the words that may stand before one. */
const BLOCK_OPENERS: ReadonlySet<string> = new Set(['for', 'while', 'until', 'select', 'if', 'case', '{', '('])
const BLOCK_CLOSERS: ReadonlySet<string> = new Set(['done', 'fi', 'esac', '}', ')'])
const BLOCK_LINKS: ReadonlySet<string> = new Set(['do', 'then', 'else', '!', 'time'])

/**
 * Whether `parts` close a block they did not open, so that whatever came
 * before them sits inside it. Asked of what FOLLOWS the sleep because the
 * tokenizer can hide an opener (the `for` after a `&` and a newline): missed
 * here it costs a note, missed in front of the sleep it would hand back half
 * a loop.
 */
function closesOuterBlock(parts: readonly string[]): boolean {
  let open = 0
  for (const part of parts) {
    // The tokenizer takes a comment to the end of the input, other lines and all.
    if (part.startsWith('#') && part.includes('\n')) return true
    for (const word of part.replace(LEFTOVER_NEW_LINE_RE, '').trim().split(WHITESPACE_RE)) {
      if (BLOCK_OPENERS.has(word)) open++
      else if (BLOCK_CLOSERS.has(word)) {
        if (--open < 0) return true
      } else if (!BLOCK_LINKS.has(word)) break
    }
  }
  return false
}

export function detectSleepPoll(command: string): SleepPoll | null {
  const parts = splitCommandWithOperators(command)
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined) continue
    const m = SLEEP_SEGMENT_RE.exec(part.trim())
    if (!m) continue
    const secs = parseInt(m[1]!, 10)
    if (secs < 2) continue
    // The sleep must be a segment of its own: preceded by nothing or a
    // sequencing operator, and followed by a sequencing operator and a command.
    const before = i > 0 ? parts[i - 1] : undefined
    if (before !== undefined && !SEQUENCE_OPERATORS.has(before)) continue
    const operator = parts[i + 1]
    if (operator === undefined || !SEQUENCE_OPERATORS.has(operator)) continue
    const after = parts.slice(i + 2)
    if (after.length === 0 || closesOuterBlock(after)) continue
    const split = splitRaw(command, after.length)
    return split && { secs, ...split }
  }
  return null
}

/**
 * The raw text around the sleep that `partsAfter` parts follow. Any sleep
 * before it, a quoted one included, has more behind it. Null when none does:
 * no note then, rather than a call that may not be shell.
 */
function splitRaw(command: string, partsAfter: number): { setup: string; command: string } | null {
  for (const m of command.matchAll(RAW_SLEEP_RE)) {
    const rest = command.slice(m.index + m[0].length).replace(LEADING_OPERATOR_RE, '').trim()
    if (splitCommandWithOperators(rest).length === partsAfter) return { setup: command.slice(0, m.index).trim(), command: rest }
  }
  return null
}

/**
 * This lane's own refusal memo — separate from the RunTests/Typecheck/Git
 * memos so a refused poll does not spend another command's escape hatch.
 */
const memo = createOneShotMemo(MEMO_LIMIT)

/** Stateful: the SECOND identical call runs, which is what the message promises. */
export function shouldRedirectSleepPoll(command: string): boolean {
  return memo.shouldRefuse(command)
}

export function resetWaitForRedirectMemoForTesting(): void {
  memo.reset()
}

export function renderWaitForRedirect(poll: SleepPoll): string {
  return `Blocked: sleep ${poll.secs} followed by a check. Use the ${WAITFOR_TOOL_NAME} tool instead: ${WAITFOR_TOOL_NAME}(${waitForCall(poll)}) — it polls internally and returns only the final output. Re-send this exact command if you genuinely need the sleep.`
}

/**
 * The advise-mode note (BashTool/redirectLanes.ts): the sleep and the check
 * have already run, so this only names the tool and the call that polls.
 */
export function renderWaitForAdvice(poll: SleepPoll): string {
  return `sleep ${poll.secs} followed by a check has a dedicated tool: ${WAITFOR_TOOL_NAME} polls the check until its output matches and returns once, instead of a round-trip per poll: ${WAITFOR_TOOL_NAME}(${waitForCall(poll)}).`
}

function waitForCall(poll: SleepPoll): string {
  return JSON.stringify({
    ...(poll.setup ? { setup: poll.setup } : {}),
    command: poll.command,
    until: '<regex you are waiting for>',
    timeout_s: Math.min(STATED_MAX_TIMEOUT_S, Math.max(30, poll.secs * 6)),
    description: '<what you wait for, 3-5 words>',
  })
}
