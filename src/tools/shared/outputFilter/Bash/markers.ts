import { escapeXmlAttr } from "src/shared/data/xml.js";
import type { PipelineResult, PreExecPlan } from "src/tools/shared/outputFilter/Bash/types.js";

const MAX_ATTR_LEN = 200;

/** Matches the opening tag of any previously-wrapped output — used to prevent double-wrapping.
 * `persisted-output`, `tool-result-summary` and `tool-result-compacted` come from the upstream
 * toolResultStorage layer, which may already have wrapped large output before this filter runs.
 *
 * `bash-output-read` ({@link wrapFileRead}) is left out on purpose: raw output
 * that opens with it is a file that holds it, a saved tool result the model
 * cats, and that read is wrapped like any other. */
export const ALREADY_WRAPPED_RE =
  /^<(?:persisted-output|tool-result-summary|tool-result-compacted|bash-output-rewritten|bash-output-filtered)/;

/** Display-only inverse of {@link wrapStdoutWithMarkers}: strips the outer
 * `<bash-output-filtered …>` / `<bash-output-rewritten …>` wrapper, or the
 * `<bash-output-read>` one of {@link wrapFileRead}, and returns just the body.
 * The wrapped form is model-facing (it discloses the rewrite / filter to the
 * model); the TUI must render the bare output, not the raw XML tag. Anchored to
 * the whole string so body content that merely contains a tag-like substring
 * is untouched. Idempotent — unwrapped input passes through. */
const WRAPPED_OUTPUT_RE =
  /^\s*<bash-output-(?:filtered|rewritten|read)(?:\s[^>]*)?>([\s\S]*)<\/bash-output-(?:filtered|rewritten|read)>\s*$/;

export function stripOutputMarkers(stdout: string): string {
  const match = WRAPPED_OUTPUT_RE.exec(stdout);
  return match ? match[1]! : stdout;
}

/** Plain-text disclosure of an executed rewrite, for the paths that must NOT
 * use {@link wrapStdoutWithMarkers}.
 *
 * The wrapper is stripped for display by exactly one renderer (the Bash success
 * one), and every other consumer prints the string it is given verbatim. The
 * error renderers do — `FallbackToolUseErrorMessage` shows the model-facing
 * text as-is — so a wrapped error put `<bash-output-rewritten original="make
 * lint 2&gt;&amp;1 | tail -40" …>` on the user's screen, XML-escaped
 * attributes and all. Teaching those renderers to unwrap is not the fix: the
 * error string carries a prefix (`Exit code N`, a git diagnosis line) AND a
 * possible suffix (the repeated-failure hint), so nothing about the wrapper is
 * anchored any more, and an unanchored strip would eat a tag-like substring out
 * of the output itself.
 *
 * A wrapper buys nothing here anyway — the error path runs no pipeline, so
 * there are no `lines=`/`reduction=` attributes to report, only the rewrite.
 * This is the same shape as the background-task disclosure in BashTool. */
export function prependRewriteNote(
  body: string,
  actual: string,
  cappedBy?: string,
): string {
  const cap = cappedBy
    ? `\nOnly the tail is shown, as the \`| ${cappedBy}\` it replaced would have.`
    : "";
  return `Note: the bash output filter rewrote this command before execution; what ran was: ${actual}${cap}\n${body}`;
}

function truncateAttr(value: string): string {
  // Truncate the raw value BEFORE escaping so the cut can never land inside
  // an escape entity (`&quo…`). The escaped result may slightly exceed
  // MAX_ATTR_LEN — the limit is cosmetic, well-formedness is not.
  if (value.length <= MAX_ATTR_LEN) return escapeXmlAttr(value);
  return `${escapeXmlAttr(value.slice(0, MAX_ATTR_LEN - 1))}…`;
}

/** Last `n` lines of `body`, preserving a trailing newline if there was one:
 * what the `| tail -N` a reducer strip removed would have printed. */
export function keepLastLines(body: string, n: number): string {
  const lines = body.split("\n");
  const trailingNewline = lines.at(-1) === "";
  if (trailingNewline) lines.pop();
  if (lines.length <= n) return body;
  return lines.slice(-n).join("\n") + (trailingNewline ? "\n" : "");
}

/** Wraps filtered/rewritten stdout in XML markers (`<bash-output-filtered>` or
 * `<bash-output-rewritten>`), with the command that ran as a truncated
 * `actual` attribute when it was rewritten. Idempotent — skips already-wrapped
 * output.
 *
 * There is no `original` attribute: the model wrote that command and has it
 * in its own call. It used to be sent anyway, and as `original=""` on every
 * result the filter alone had touched — 3,315 of them since 09-01 in the
 * 12-01 census. */
export function wrapStdoutWithMarkers(
  rawStdout: string,
  plan: PreExecPlan,
  pipelineResult: PipelineResult | null,
  exitCode?: number,
): string {
  // Idempotency: don't double-wrap
  if (ALREADY_WRAPPED_RE.test(rawStdout)) return rawStdout;

  const rewrite = plan.rewrite;
  const hasRewrite = rewrite !== null;
  // A pipeline that ran but applied zero stages didn't change the output — wrapping it as
  // "filtered" would be misleading to the model, so treat it the same as no filter.
  const hasFilter =
    pipelineResult !== null && pipelineResult.applied.length > 0;

  // No rewrite, no filter — pass through
  if (!hasRewrite && !hasFilter) return rawStdout;

  const body = pipelineResult?.body ?? rawStdout;
  const reduction = pipelineResult?.reductionPct ?? 0;
  // Concrete line-count evidence: "you got <bodyLines> of <originalLines> lines, errors
  // preserved". This is what tells the model the filter already trimmed the output, so
  // piping to head/tail is redundant (and would risk cutting the preserved error tail).
  const lines = pipelineResult
    ? ` lines="${pipelineResult.bodyLines}/${pipelineResult.originalLines}"`
    : "";

  // A reducer strip reports the status the model's own pipeline would have had
  // (0 — `tail` succeeds), so the base command's failure would otherwise be
  // invisible. Disclose it here rather than flipping the whole result to an
  // error, which is what used to happen and what cost the model its line cap.
  const exit =
    plan.droppedReducer && exitCode !== undefined && exitCode !== 0
      ? ` exit="${exitCode}"`
      : "";

  const actual = hasRewrite ? ` actual="${truncateAttr(rewrite.to)}"` : "";
  const wrapped = hasFilter
    ? `<bash-output-filtered${actual}${exit}${lines} reduction="${reduction}%">${body}</bash-output-filtered>`
    : `<bash-output-rewritten${actual}${exit}>${body}</bash-output-rewritten>`;

  // One rule for every marker: it is sent only when it is smaller than what
  // the model would have got without the filter.
  //
  // The wrapper is not free, and below that line it is not load-bearing
  // either: its job is to tell the model the output was ALREADY trimmed, so
  // that piping to head/tail is redundant and would risk cutting the preserved
  // error tail. A filter that trimmed less than the disclosure costs has
  // nothing to disclose. Five specs shipped net-negative on their own fixtures
  // this way — gh-run-list −42.9%, gh-issue-list −42.2%, ruff-clean −42.1%,
  // git-status −38.9%, gh-pr-list −23.5%.
  //
  // Two exceptions keep the marker whatever it costs, because each carries
  // something the model cannot infer from the output:
  // - `exit=`: the stripped `| tail -N` reported 0 for a command that failed;
  // - a command the spec rewrote (`git log` → `git log --oneline`): what ran
  //   prints a different format, and nothing short of the marker says so.
  if (exit !== "" || (hasRewrite && !plan.droppedReducer)) return wrapped;

  // What the model would have got: its own `| tail -N` for a stripped
  // reducer — the rewrite marker that used to be exempt here cost more than
  // that tail on 811 results since 09-01 (12-01 census) — and the raw output
  // otherwise, `| cat` and a byte `tail -c` included (no line count to keep).
  const tailLines = plan.droppedReducer?.lines ?? null;
  const baseline = tailLines === null ? rawStdout : keepLastLines(rawStdout, tailLines);
  if (wrapped.length < baseline.length) return wrapped;
  // What is dropped is the TAG, never the body. Falling back to the baseline
  // would be smaller still and is wrong: `replace` rules edit content rather
  // than merely shorten it, and one of them redacts a matched secret at equal
  // length. Trading that for bytes hands the secret back.
  //
  // And the tag goes only when that pays: a body that is itself larger than
  // the baseline — a run collapsed to `line (×N)` at the end of what the
  // model's `tail -2` would have shown as two short repeats — is more than
  // the model's command prints either way, and bare it would read as that
  // command's output.
  return body.length <= baseline.length ? body : wrapped;
}

/** The wrapper for a read that came back whole (`CLAUDIN_BASH_READ_LANE`,
 * readLane.ts): a file's bytes exactly as the command printed them, or every
 * match of a search, maybe grouped by file.
 *
 * It has two readers. The tool-result summarizer stands aside for output that
 * opens with it (`isAlreadyCompacted`), and cuts any other Bash result of 8k
 * chars or more to a head and tail with a saved file, which the model then
 * reads again: uncapping these reads without a tag measured +79% tool-result
 * chars and +19% cost (session-cache-ab, 2026-09-23). And the model, to which
 * the `<bash-output-filtered … reduction="0%">` this replaced read as output
 * the filter had been through. So every such read wears it, whatever its size.
 *
 * No attributes: nothing was cut, so there is nothing to count. */
export function wrapFileRead(body: string): string {
  return `<bash-output-read>${body}</bash-output-read>`;
}
