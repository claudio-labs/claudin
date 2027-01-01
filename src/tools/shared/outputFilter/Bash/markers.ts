import type { PipelineResult } from "src/tools/shared/outputFilter/Bash/types.js";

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
 * `<bash-output-filtered …>` wrapper, or the `<bash-output-read>` one of
 * {@link wrapFileRead}, and returns just the body. The wrapped form is
 * model-facing; the TUI must render the bare output, not the raw XML tag.
 * Anchored to the whole string so body content that merely contains a tag-like
 * substring is untouched. Idempotent — unwrapped input passes through.
 *
 * `bash-output-rewritten` is in transcripts from before 2027-01-02, when the
 * filter could change the command that ran. */
const WRAPPED_OUTPUT_RE =
  /^\s*<bash-output-(?:filtered|rewritten|read)(?:\s[^>]*)?>([\s\S]*)<\/bash-output-(?:filtered|rewritten|read)>\s*$/;

export function stripOutputMarkers(stdout: string): string {
  const match = WRAPPED_OUTPUT_RE.exec(stdout);
  return match ? match[1]! : stdout;
}

/** Wraps filtered stdout in `<bash-output-filtered>`, with how many lines are
 * left of how many. Idempotent — skips already-wrapped output.
 *
 * The wrapper is not free: it is sent only when the whole is smaller than the
 * raw output. Its job is to tell the model the output was ALREADY trimmed, so
 * that piping to head/tail is redundant and would risk cutting the preserved
 * error tail; a filter that trimmed less than the disclosure costs has nothing
 * to disclose. */
export function wrapStdoutWithMarkers(rawStdout: string, { applied, body, bodyLines, originalLines, reductionPct }: PipelineResult): string {
  // Idempotency: don't double-wrap
  if (ALREADY_WRAPPED_RE.test(rawStdout)) return rawStdout;
  // A pipeline that ran but applied zero stages didn't change the output — wrapping it as
  // "filtered" would be misleading to the model.
  if (applied.length === 0) return rawStdout;
  const wrapped = `<bash-output-filtered lines="${bodyLines}/${originalLines}" reduction="${reductionPct}%">${body}</bash-output-filtered>`;
  if (wrapped.length < rawStdout.length) return wrapped;
  // What is dropped is the TAG, never the body. Falling back to the raw output
  // would be smaller still and is wrong: `replace` rules edit content rather
  // than merely shorten it, and one of them redacts a matched secret at equal
  // length. Trading that for bytes hands the secret back. And a body that is
  // itself larger than the raw output keeps its tag: bare, it would read as
  // that output.
  return body.length <= rawStdout.length ? body : wrapped;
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
