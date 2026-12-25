/**
 * The generic floor — the stages every Bash result gets, whatever it ran.
 *
 * ## Why this exists
 *
 * `applyPipeline` already implements every stage here, and none of them knows
 * anything about the command: `stripAnsi` strips escapes, `collapseRuns`
 * collapses adjacent identical lines. They simply never ran unless a registered
 * spec turned them on, and `findFilterForCommand` resolves a spec for only a
 * minority of what the agent actually types.
 *
 * Measured by replaying 19,060 recorded Bash calls
 * (`scripts/bench/tokens/measure-bash-filter-replay.test.ts`): the filter
 * covered 5.8% of calls and removed 2.3% of pre-filter characters. The gate that
 * blocked the rest is not a missing spec — it is the SHAPE of the command.
 * 51.9% of the characters come from a command with a non-reducer pipe, 10.3%
 * from a chain whose segments resolve to different filters, 3.6% from a subshell
 * or a `for` loop. `registry.ts` bypasses all three by construction, and
 * correctly so: it cannot know which segment produced which line, so it cannot
 * pick one segment's spec. The floor does not need to know. It is the answer to
 * "what can be said about output when nothing is known about the command".
 *
 * Re-measured 2026-08-29 over a fresh 60-day corpus (18,310 calls, 20.4M
 * chars) and the shape census barely moved: 50.7% of characters behind a
 * non-reducer pipe, 10.2% behind a chain with disagreeing heads, 4.2% behind a
 * subshell or `for`. Only 6.8% sits in `atomic, no filter registered` — the one
 * bucket a MISSING SPEC can explain, and therefore the whole ceiling of any
 * round that adds matching rules. Widening the execution-prefix layer
 * (`pipeline.ts`) to cover `bundle exec`, `conda run`, container `exec` and
 * path-prefixed binaries moved this corpus by +4 calls and +333 characters:
 * the forms it adds belong to ecosystems this corpus does not contain. That is
 * an argument for keeping the coverage and against expecting a number from it
 * here — not a reason to go after the shape buckets, which stay out of reach
 * for the attribution reason above.
 *
 * ## Why these stages and not the others
 *
 * Every stage in the floor has to be safe on output nobody has looked at:
 *
 * - `dedupGlobal` is excluded. Removing non-adjacent duplicate lines destroys a
 *   table whose column repeats, a list with legitimate repeats, and any format
 *   where line position carries meaning. A spec can opt in because its author
 *   knows the format; the floor does not. Priced anyway, so the safety decision
 *   has a number on it: it would take the floor from 1.8% to 3.3%.
 * - `truncateLineAt` is excluded. Cutting a long line mid-way turns a one-line
 *   JSON document or a base64 blob into something the model can neither read nor
 *   repair, which is strictly worse than sending it whole.
 * - `collapseRuns` is safe: the run's first line survives verbatim, gains a
 *   ` (×N)` count, and nothing that was not literally repeated is touched.
 * - `collapseDigitTemplates` is excluded, after running here fenced from
 *   2026-08 to 2026-12. It folds a run of five or more adjacent lines identical
 *   except for their digits into the first one plus `(N updates)`, on the
 *   assumption that such a run is progress noise. Two fences
 *   (`looksLikeLocationList`, `looksLikeDiagnostics`) kept it off grep hits and
 *   compiler errors, and the assumption still failed on everything else that
 *   shares the shape: timestamped log rows, `ls -l` rows, numbered `awk`
 *   output. The 12-01 census found 242 folded results since 09-01 (204k
 *   chars); the model re-fetched the same data after 43% of them (23% after an
 *   uncut result), and none of the folded runs was real progress output.
 *   Every line of a fold names a different thing and none is recoverable from
 *   the one kept, so it is a cut that cannot say what it cut. A spec or user
 *   filter whose author knows the format may still turn it on.
 * - `stripAnsi` is safe: escape sequences are display instructions, and the
 *   model is not a terminal.
 * - `groupMatchLines` is lossless — every line survives in its original
 *   order, only the repeated `path:` prefix is hoisted — and is fenced anyway:
 *   a reshape that fired on output it misread would be worse than one that
 *   never fires. It reads the BODY rather than the command because the
 *   `grep-rg` spec reaches only 0.14% of grep traffic; see its own doc
 *   comment. It runs before the cap, which spares its headers.
 *
 * ## The cap is a different kind of thing
 *
 * A head/tail cap can delete the line that mattered, which none of the above
 * can. It is the largest arm by an order of magnitude — 18.0% of recorded
 * characters at 60 lines, against 1.8% for the whole floor — and it is fenced
 * accordingly: only where NO spec matched, never on a body that looks
 * structured, never when the caller does its own budgeting, never on a read
 * the model directed (`readLane.ts`, `index.ts`), and off entirely under
 * either of its two switches — `CLAUDIN_DISABLE_BASH_FILTER_CAP` or
 * `bashOutputFilterCapEnabled: false`. It gets its own switch rather than
 * riding the filter's master toggle because the two answer different questions:
 * turning the filter off gives up the lossless stages too, and someone who
 * distrusts only the cut should not have to.
 *
 * "Only where no spec matched" used to be justified here by `tsc`, which omits
 * `maxLines` because every error line counts. That justification did not hold as
 * written: the spec fence protects `bunx tsc --noEmit` and protects nothing when
 * the same compiler runs as `./scripts/check.sh` or behind a pipe, which is how
 * the registry sees most of it. A command fence cannot carry a claim about
 * output. So the claim is enforced where it is true — on the body
 * (`looksLikeDiagnostics`), whatever produced it.
 *
 * ## Where it may and may not be applied
 *
 * ONLY in `applyBashFilterToStdout`, never in `planBashFilter`. The plan gates
 * the reducer-pipe strip on having resolved a filter (`index.ts`), so a floor
 * that made `plan.filter` always truthy would rewrite every `cmd | tail -20`
 * into a bare `cmd` and execute THAT — running the full command the model asked
 * to trim. The floor is a property of the output, not of the command.
 */
import { isEnvDefinedFalsy, isEnvTruthy } from "src/shared/envUtils.js";
import { getGlobalConfig } from "src/platform/config/config.js";
import type { FilterSpec, KeepLines } from "src/tools/shared/outputFilter/Bash/types.js";
import { LS_LA_LINE } from "src/tools/shared/outputFilter/Bash/filters/ls.js";
import { groupMatchLines, matchedFile } from "src/tools/shared/outputFilter/Bash/groupMatchLines.js";

/** Matches nothing: the floor is applied directly, never resolved by name. */
const NEVER_RE = /(?!)/;

/**
 * Above this many lines, unmatched output keeps its head and tail and loses the
 * middle. Chosen from the corpus sweep in
 * `scripts/bench/tokens/measure-bash-cap-sizing.test.ts`, not from taste: 60
 * lines takes 18.0% of characters over 1,061 of 13,575 eligible results, where
 * 100 takes 8.1% over 328 and 200 is inert here at 0.9% over 25.
 */
export const FLOOR_CAP_LINES = 60;

/** Read once at module load, like the sibling filter kill-switch in BashTool. */
const CAP_DISABLED = isEnvTruthy(process.env.CLAUDIN_DISABLE_BASH_FILTER_CAP);

/**
 * The two switches are read at different times because they change at different
 * times. The environment is fixed for the life of the process, so reading it
 * once at load is the whole story. The config key is not: the user flips it in
 * `/config` and expects the next command to obey, so it is read per call —
 * `getGlobalConfig` is memoized, and this runs once per Bash result.
 */
export function isFloorCapEnabled(): boolean {
  return !CAP_DISABLED && getGlobalConfig().bashOutputFilterCapEnabled !== false;
}

/**
 * On by default since 2026-09-25, `CLAUDIN_CAP_KEEP_PATHS=0` turns it off: the
 * cut keeps every line of the middle that is only a path — a `git ls-files`,
 * `find` or `wc -l` listing — where it stands, and cuts the rest.
 *
 * The command a model opens a session with, `git ls-files && cat README.md
 * package.json && wc -l …`, prints ~143 lines on a small project, and the
 * 15+15 cut drops the middle of the listing. In the session A/B it hid
 * `src/regions.ts` in every capped session, and in 43 of 80 of them a hidden
 * file was read later in a call of its own (team memory
 * `request-count-levers-2026-09-24`, round 3). Turning the cap off fixed that
 * and cost more: README.md came through whole from `cat`, was never Read, and
 * the Patch on it hit the read gate. Keeping the paths while cutting the prose
 * fixes the first without the second.
 *
 * Measured 2026-09-25 (session A/B, N=8): every capped listing kept its src/
 * paths, and no hidden file was read late (base: 5 of 8 sessions); cost −1%.
 * The user turned it on by default the same day.
 *
 * Read per call, unlike CAP_DISABLED, so a test can set it.
 */
function isCapKeepPathsEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_CAP_KEEP_PATHS);
}

/** Past this many path lines — a `find` over a big tree — the plain cut. */
export const MAX_KEPT_PATH_LINES = 200;

const COUNTED_PATH_RE = /^\s*\d[\d.,]*[BKMGTP]?\s+(\S+)$/;
const PATH_CHARS_RE = /^[\w.@+~/-]+$/;
const PATH_SHAPE_RE = /\/|(?:^|[\w-])\.[A-Za-z][\w-]*$/;
/**
 * An `ls -l` row: `filters/ls.ts`'s `LS_LA_LINE` without its flags. A global
 * regex carries `lastIndex` from one `test` to the next, and a line is tested
 * alone, so `^`/`$` need no `m`.
 */
const LS_LONG_ROW_RE = new RegExp(LS_LA_LINE.source);
/** The header `ls` prints over each directory it lists: `src/agent:`. */
const LS_DIR_HEADER_RE = /^[\w.@+~/-]+:$/;
/** `ls -l`'s block count over each directory: `total 48`, `total 1.2M`. */
const LS_TOTAL_RE = /^total [\d.,]+[KMGTP]?$/;

/**
 * A line that is only a path — `src/a.ts`, `./b/`, `/abs/c.json`,
 * `.gitignore` — or a count and a path, the way `wc -l` and `du` print them.
 * It needs a `/` or an extension, so a lone word of prose is not one.
 *
 * Or a line of an `ls -l` listing: a row, a directory header, a `total`. The
 * 12-01 census found 44 cuts that fell only on listings since 09-01, 42 of
 * which this keeps whole; the model listed the same directories again after
 * them. A row names one entry, as a bare path does.
 */
export function isPathLine(line: string): boolean {
  if (LS_LONG_ROW_RE.test(line) || LS_DIR_HEADER_RE.test(line) || LS_TOTAL_RE.test(line)) return true;
  const token = COUNTED_PATH_RE.exec(line)?.[1] ?? line.trim();
  return token.length > 0 && PATH_CHARS_RE.test(token) && PATH_SHAPE_RE.test(token);
}

/**
 * Whether a cut needs this line for its file to be named: a line of a listing,
 * the header of a grouped file (`groupMatchLines`), or the first of its lines
 * where nothing grouped them. What a cut leaves under a header is still that
 * file's, since no header goes.
 */
function namesAFile(line: string, i: number, middle: readonly string[]): boolean {
  const file = matchedFile(line);
  if (file === null) return isPathLine(line);
  return i === 0 || matchedFile(middle[i - 1]!) !== file;
}

export const KEEP_PATH_LINES: KeepLines = { test: namesAFile, max: MAX_KEPT_PATH_LINES };

/**
 * One cut for Bash output in place of two, on by default since 2026-10-09;
 * `CLAUDIN_BASH_ONE_CUT=0` brings back the cap as it was.
 *
 * Two cutters reached the same result: this floor's cap (past 60 lines, 15
 * head + 15 tail) and the tool-result summarizer (past 8k chars, 40 head + 60
 * tail and the lines around the errors), each standing aside once the other
 * had cut. The harsher one ran first, on less: a 61-line result of 2k chars
 * lost half its lines, and a read that slipped past the cap was cut again
 * downstream. Now the cap is the only cut — later, gentler, with
 * the summarizer's error windows; the summarizer itself no longer cuts at all
 * (2026-10-10). Diagnostics, which the cap never touched, take it past
 * ONE_CUT_DIAGNOSTICS_CHARS, where the summarizer used to cut them.
 *
 * The cut keeps the summarizer's 40 head and 60 tail lines and takes only what
 * lies between, so there is no trigger of its own. Sized on the recorded
 * corpus (`scripts/bench/tokens/measure-bash-cap-sizing.test.ts`, "one cut",
 * 2026-10-09): over 60 days it cuts 60 non-read results where the cap cut 180,
 * and removes 0.6% of their chars where the cap removed 2.9% — a fifth of the
 * cap's saving, on output the model re-read or re-ran after 20% of the cuts
 * (`cut-refetch-census.ts`). In the session A/B on top of the read lane
 * (2026-10-09, N=5) it cost −4% on Sonnet 5.5 and +1% on Opus 5.5, both
 * inside the noise, with tool-result chars +5%. Read per call, so a test can
 * set it.
 */
export function isOneCutEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env.CLAUDIN_BASH_ONE_CUT);
}

export const ONE_CUT_HEAD_LINES = 40;
export const ONE_CUT_TAIL_LINES = 60;
/** The summarizer's Bash threshold, which diagnostics were cut at before the one cut took its place. */
export const ONE_CUT_DIAGNOSTICS_CHARS = 8_000;

/**
 * The most lines a bounded read could declare, and print, and still come back
 * whole under the keep the read lane replaced (`CLAUDIN_CAP_KEEP_BOUNDED`,
 * #252). The lane bounds a read by chars instead; the census and the sizing
 * report still replay the old rule against this.
 */
export const BOUNDED_READ_MAX_LINES = 150;

/**
 * Whether a head/tail cap may cut this body at all.
 *
 * A single line has no middle to remove, and a JSON document survives neither
 * half — half a document is not a smaller document, it is an unparseable one,
 * which is worse for the model than the whole thing. Deliberately a shape test
 * on the first non-blank character rather than a parse: running `JSON.parse`
 * over every megabyte of command output to decide whether to trim it costs more
 * than the trim saves.
 */
export function isCappableBody(text: string): boolean {
  const first = text.trimStart()[0];
  if (first === "{" || first === "[") return false;
  return text.trimEnd().includes("\n");
}

// ---------------------------------------------------------------------------
// What the body is, for the two stages that cannot be decided by shape alone
// ---------------------------------------------------------------------------

/**
 * A line naming a place: `src/a.ts:12:`, `src/a.ts(12,5):`, `./main.go:12:2:`.
 *
 * Requires an extension before the separator, which is what keeps it off
 * ordinary prose containing a colon and a number.
 */
const LOCATION_RE = /[\w./\\-]*[\w-]\.[A-Za-z]\w*[:(]\d+/;

/**
 * A compiler or linter diagnostic: `error TS2322:`, `error[E0308]:`,
 * `warning: unused`. The bounded gap is what stops it matching a sentence that
 * happens to contain the word and, far later, a colon.
 */
const DIAGNOSTIC_RE = /\b(?:error|warning)\b[^\n]{0,40}?[:[]/i;

/** Enough lines to characterise a body without walking a megabyte of it. */
const SAMPLE_LINES = 200;

/**
 * A majority rather than "any line", because one stray `error:` in a log is not
 * a diagnostic dump, and a majority rather than "all" because real output ends
 * with a summary line that matches nothing.
 */
function majorityOfLines(text: string, re: RegExp): boolean {
  let total = 0;
  let hits = 0;
  for (const line of text.split("\n", SAMPLE_LINES)) {
    if (line.trim() === "") continue;
    total++;
    if (re.test(line)) hits++;
  }
  return total > 0 && hits / total >= 0.6;
}

/**
 * Whether the body reads as a list of distinct locations — grep hits, a file
 * enumeration, a stack of frames.
 *
 * The floor no longer asks — it fenced the digit collapse, which left the
 * floor on 2026-12-01 (see the header). The corpus benches still replay that
 * fence: `src/a.ts:1:x` through `src/a.ts:98:x` is one digit template and 98
 * distinct answers.
 */
export function looksLikeLocationList(text: string): boolean {
  return majorityOfLines(text, LOCATION_RE);
}

/**
 * Whether the body reads as compiler or linter diagnostics.
 *
 * The only body-level veto the CAP has: a diagnostic list is precisely the
 * output where the line that mattered is as likely to be the 40th as the 1st
 * or the 98th, and where the model cannot recover what was cut without
 * re-running the build.
 */
export function looksLikeDiagnostics(text: string): boolean {
  return majorityOfLines(text, DIAGNOSTIC_RE);
}

/** The floor as a standalone spec, for output that matched no registered spec. */
export const GENERIC_FLOOR: FilterSpec = {
  name: "generic-floor",
  matchCommand: NEVER_RE,
  stripAnsi: true,
  collapseRuns: true,
};

/**
 * The floor for a FAILING command — `collapseRuns` and nothing else.
 *
 * `stripAnsi` is dropped here, and the reason is that this string has two
 * readers. Everywhere else the output is model-facing and an escape sequence is
 * a display instruction the model is not a terminal for. An error string is
 * printed VERBATIM to the user's terminal by the error renderers, where the red
 * on `ERROR` is doing its job. Stripping it would trade a real saving of 0.2%
 * for a worse-looking failure, which is the wrong way round.
 *
 * Everything lossier is out for a sharper reason: on a failure the reader is
 * looking for what broke. A spec's `keepLinesMatching` was written for a
 * successful run and would drop the traceback, a `matchOutput` sentinel would
 * replace the body with "✓ ok", and a head/tail cap would cut whichever end the
 * cause happened to be at. Collapsing a run of literally identical lines is the
 * one edit that cannot hide the cause — the first of them survives verbatim.
 */
export const ERROR_FLOOR: FilterSpec = {
  name: "error-floor",
  matchCommand: NEVER_RE,
  collapseRuns: true,
};

/**
 * The spec to actually run: `spec` with the floor filling in what it left unset,
 * or the floor alone when nothing matched.
 *
 * The merge only fills gaps — a spec that explicitly sets `stripAnsi: false`
 * keeps it. That matters because the floor applies to MATCHED specs too, which
 * is the half of this that fixes existing filters rather than new traffic: on
 * the recorded corpus, of 2,717 calls that resolved a spec, exactly one had its
 * output changed. `git-diff`, `grep-rg`, `bun-test`, `find` and `tsc` all
 * matched and removed nothing.
 *
 * Only the two always-safe stages reach a matched spec. The rest are properties
 * of the OUTPUT and the call site rather than of the spec, so the caller decides
 * them and they apply to unmatched output alone:
 *
 * - `groupMatches` — hoist the repeated `path:` prefix (lossless, and leaves
 *   what it cannot account for as printed).
 * - `cap` — the destructive head/tail cut is allowed here at all.
 */
export function withGenericFloor(
  spec: FilterSpec | null,
  opts?: { groupMatches?: boolean; cap?: boolean },
): FilterSpec {
  if (spec) {
    return {
      ...spec,
      stripAnsi: spec.stripAnsi ?? true,
      collapseRuns: spec.collapseRuns ?? true,
    };
  }
  const groupMatches = opts?.groupMatches === true;
  const cap = opts?.cap === true;
  if (!groupMatches && !cap) return GENERIC_FLOOR;
  return {
    ...GENERIC_FLOOR,
    ...(groupMatches ? { renderBody: groupMatchLines } : {}),
    ...(cap ? floorCut() : {}),
  };
}

/** The floor's cut as spec fields: the one cut's 40+60 with its error windows, or the 60-line cap it replaced, and the path spare. */
function floorCut(): Pick<FilterSpec, "maxLines" | "headLines" | "tailLines" | "spareErrors" | "keepLines"> {
  return {
    ...(isOneCutEnabled()
      ? {
          maxLines: ONE_CUT_HEAD_LINES + ONE_CUT_TAIL_LINES,
          headLines: ONE_CUT_HEAD_LINES,
          tailLines: ONE_CUT_TAIL_LINES,
          spareErrors: true,
        }
      : { maxLines: FLOOR_CAP_LINES }),
    ...(isCapKeepPathsEnabled() ? { keepLines: KEEP_PATH_LINES } : {}),
  };
}

/**
 * `spec` for a chain where another program prints beside its command
 * (`registry.ts`): its own stages, and the floor's cut in place of its own
 * head/tail cap.
 *
 * A spec's cap is sized for its own command's output, and on such a chain it
 * cut the other programs' lines by that budget — `du -sh src; ls; python3 …;
 * sed -n 1,60p f` took `du`'s 30+30 (census 12-01). The floor's cut is the
 * one sized for output nobody attributed. The stages stay: a `source
 * .venv/bin/activate` or a `mkdir -p out` in front of `pytest` prints
 * nothing they would misread.
 *
 * A spec with no cap of its own (`tsc`'s every error counts) gains none, and
 * with the floor's cap switched off the swap leaves no cap at all.
 */
export function withFloorCap(spec: FilterSpec): FilterSpec {
  if (spec.maxLines === undefined && spec.headLines === undefined && spec.tailLines === undefined) return spec;
  const { maxLines: _maxLines, headLines: _headLines, tailLines: _tailLines, ...stages } = spec;
  return isFloorCapEnabled() ? { ...stages, ...floorCut() } : stages;
}
