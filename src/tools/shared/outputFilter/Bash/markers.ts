import type { PipelineResult } from "src/tools/shared/outputFilter/Bash/types.js";

/** Matches the opening tag of any previously-wrapped output — used to prevent double-wrapping.
 * `persisted-output`, `tool-result-summary` and `tool-result-compacted` come from the upstream
 * toolResultStorage layer, which may already have wrapped large output before this filter runs. */
export const ALREADY_WRAPPED_RE =
  /^<(?:persisted-output|tool-result-summary|tool-result-compacted|bash-output-rewritten|bash-output-filtered)/;

/** The inverse of {@link wrapStdoutWithMarkers}: the body without its tag, which
 * is the model's to read and not the TUI's to draw. Anchored to the whole string
 * so a body that merely contains a tag-like substring is untouched. Idempotent —
 * unwrapped input passes through.
 *
 * `bash-output-read` and `bash-output-rewritten` are in transcripts from before
 * 2027-01-02: every read had the first, and the filter could change the command
 * that ran. */
const WRAPPED_OUTPUT_RE =
  /^\s*<bash-output-(?:filtered|rewritten|read)(?:\s[^>]*)?>([\s\S]*)<\/bash-output-(?:filtered|rewritten|read)>\s*$/;

export function stripOutputMarkers(stdout: string): string {
  const match = WRAPPED_OUTPUT_RE.exec(stdout);
  return match ? match[1]! : stdout;
}

/** Wraps what a filter of the user's left of an output in
 * `<bash-output-filtered>`, with how many lines are left of how many.
 * Idempotent — skips already-wrapped output.
 *
 * The wrapper is not free: it is sent only when the whole is smaller than the
 * raw output. A filter that trimmed less than the disclosure costs has nothing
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
