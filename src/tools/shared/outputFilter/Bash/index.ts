import { ClaudeError } from "src/shared/errors.js";
import { isEnvDefinedFalsy } from "src/shared/envUtils.js";
import { logError } from "src/shared/log.js";
import { writeOutShortVariables } from "src/platform/bash/shortVariables.js";
import { ALREADY_WRAPPED_RE, wrapStdoutWithMarkers } from "src/tools/shared/outputFilter/Bash/markers.js";
import { applyPipeline, countLines, hasCompound } from "src/tools/shared/outputFilter/Bash/pipeline.js";
import {
  ERROR_FLOOR,
  isCappableBody,
  isFloorCapEnabled,
  isOneCutEnabled,
  looksLikeDiagnostics,
  withGenericFloor,
} from "src/tools/shared/outputFilter/Bash/floor.js";
import {
  parsePureFileRead,
  type ReadWord,
} from "src/tools/shared/outputFilter/Bash/fileReadShape.js";
import { groupMatchLines, printsMatchLines } from "src/tools/shared/outputFilter/Bash/groupMatchLines.js";
import { modelDirectedRead, type ReadKind } from "src/tools/shared/outputFilter/Bash/readLane.js";
import { dropNoise, nameDiffFilesOnce } from "src/tools/shared/outputFilter/Bash/noise.js";
import { dropProgress } from "src/tools/shared/outputFilter/Bash/progress.js";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";
import type { FilterPlan } from "src/tools/shared/outputFilter/Bash/types.js";

export type { MatchOutputRule, ReplaceRule } from "src/tools/shared/outputFilter/types.js";
export type { FilterPlan, FilterSpec, PipelineResult } from "src/tools/shared/outputFilter/Bash/types.js";

// ---------------------------------------------------------------------------
// Safe apply — fail-open wrapper (architecture §13)
// ---------------------------------------------------------------------------

function safeApply<T>(label: string, fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (e) {
    logError(new ClaudeError(`bash-output-filter: ${label} failed, falling back`, { cause: e }));
    return fallback;
  }
}

/**
 * The read lane, on by default since 2026-10-09; `CLAUDIN_BASH_READ_LANE=0`
 * turns it off, and every read takes the cut again. A read the model directed
 * (readLane.ts) — whole files, slices it bounded, matches in files it named —
 * comes back whole instead of capped, a file byte for byte and matches grouped
 * by file; a pure print of files too long for that keeps the whole files that
 * fit (`overBudgetFileRead`). Read once at module load, like the cap's own
 * kill-switch in floor.ts.
 *
 * It replaced two rules that each refused the other's reads: the pass-through
 * of pure prints (`CLAUDIN_BASH_FILE_READ_PASSTHROUGH`, never on by default)
 * and the keep of command-bounded reads (`CLAUDIN_CAP_KEEP_BOUNDED`, #252).
 * Measured in the session A/B on Sonnet 5.5 (2026-10-09, N=5, simultaneous
 * arms, every session graded 18/18): $0.316 against $0.441 (−28%, ranges
 * separated; placebo $0.476), the first edit at call 2 instead of 5, no Read
 * after a cut. On Opus 5.5, which reads with Read, every arm sat inside the
 * placebo's noise, with no read-gate refusal.
 */
const READ_LANE = !isEnvDefinedFalsy(process.env.CLAUDIN_BASH_READ_LANE);

/**
 * The largest read the read lane leaves whole. Bash pages a result over 30k
 * chars (`maxResultSizeChars`, BashTool.tsx) behind a pointer to its saved
 * file; the margin keeps the wrapper and the notes after it under that line,
 * so a read that fits is shown in one piece. Above it a read that only
 * prints files is cut to whole files (`overBudgetFileRead`), and any other
 * takes the cap exactly as it always has.
 */
export const FILE_READ_PASSTHROUGH_MAX_CHARS = 28_000;

/**
 * Whether this result is a read the read lane leaves whole. Never for a caller
 * that budgets the result itself (`GitTool`).
 */
function uncutRead(rawStdout: string, plan: FilterPlan): ReadKind | null {
  if (!READ_LANE || rawStdout.length > FILE_READ_PASSTHROUGH_MAX_CHARS) return null;
  if (plan.callerBudgets === true) return null;
  // A matched spec keeps its say over a mixed read, as it had over a
  // bounded one; a pure print of files was never a spec's to cut.
  const command = writeOutShortVariables(plan.command);
  if (plan.filter !== null && parsePureFileRead(command) === null) return null;
  return modelDirectedRead(command);
}

/**
 * What a pure read prints when it is too long for the pass-through — over
 * FILE_READ_PASSTHROUGH_MAX_CHARS, or `spilled` to disk by the shell, whose
 * stdout then holds only the first 30 KB — and only when it prints nothing but
 * files: BashTool then keeps the whole files that fit and names the rest
 * (`fitWholeFiles`, BashTool/creditShownFiles.ts) before this filter runs,
 * where the cap would keep 30 lines and a spill its first page, the rest left
 * for the model to read back.
 *
 * Null with the flag off, and for a read with a listing segment (`ls`, `git
 * ls-files`, `wc`): a page of names is output the cap was made for, not a run
 * of whole files to fit.
 */
export function overBudgetFileRead(
  rawStdout: string,
  plan: FilterPlan,
  spilled: boolean,
): readonly ReadWord[] | null {
  return safeApply(
    "overBudgetFileRead",
    () => {
      if (!READ_LANE) return null;
      if (!spilled && rawStdout.length <= FILE_READ_PASSTHROUGH_MAX_CHARS) return null;
      const read = parsePureFileRead(writeOutShortVariables(plan.command));
      return read && !read.lists ? read.reads : null;
    },
    null,
  );
}

/**
 * Whether this RESULT may take the floor's lossy stages — the half of the fence
 * that depends on the output and the call site rather than on the spec.
 *
 * Two conditions gate both stages, neither recoverable by looking at what came
 * back:
 *
 * - the body looks structured, where cutting the middle corrupts it rather
 *   than shortening it;
 * - the caller budgets the result itself (`GitTool`), so a cut here is spent
 *   twice and desynchronises its delta lane.
 *
 * Past that they diverge, because they are not equally wrong on the same body.
 * A page of `src/a.ts:12:…` is what `groupMatchLines` exists for; a page of
 * diagnostics is something the old cap may not touch, since every line names a
 * different failure and none of them is recoverable from the ones kept. The
 * one cut spares it by size, like any other output. See `looksLikeDiagnostics`
 * and `isOneCutEnabled` in `floor.ts`. The digit collapse is not offered here
 * at all — see the floor's header for why.
 *
 * The third condition — a filter of the user's matched, and it already says what
 * to keep — is NOT repeated here: `withGenericFloor` returns early for one and
 * never reads these options.
 *
 * The cap alone carries a kill-switch, being the only one that can delete the
 * line that mattered.
 */
function floorOptionsFor(
  rawStdout: string,
  plan: FilterPlan,
): { groupMatches: boolean; cap: boolean } {
  const eligible = plan.callerBudgets !== true && isCappableBody(rawStdout);
  if (!eligible) {
    return { groupMatches: false, cap: false };
  }
  const cuttable = isOneCutEnabled() || !looksLikeDiagnostics(rawStdout);
  return {
    groupMatches: printsMatchLines(plan.command),
    cap: cuttable && isFloorCapEnabled(),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** What the command alone says about its output: the user's filter for it, and whether it chains.
 *
 * `callerBudgets` (default false) is for a caller that budgets the result itself
 * and needs the filter to stop at noise removal — see `FilterPlan`. */
export function planBashFilter(command: string, opts?: { callerBudgets?: boolean }): FilterPlan {
  const callerBudgets = opts?.callerBudgets === true;
  return safeApply(
    "planBashFilter",
    () => ({
      command,
      filter: findFilterForCommand(command),
      isCompound: hasCompound(command),
      callerBudgets,
    }),
    { command, filter: null, isCompound: false, callerBudgets },
  );
}

/** What the model gets for a run, and whether the middle of it was cut out. */
export type FilteredOutput = { readonly text: string; readonly cut: boolean };

/**
 * What the model gets for `rawStdout`: the output as printed, less what says
 * nothing of the run (`noise.ts`, `progress.ts`, `floor.ts`), and cut in the
 * middle when it is long. The only thing that tells of it is the marker where
 * lines were cut, which names the file that has all of them when the caller
 * saved one (`savedIn`). A filter of the user's own can do anything to the
 * output, so what it leaves comes in a tag that says so.
 *
 * Fail-open: any exception returns `rawStdout`.
 */
export function filterBashOutput(
  rawStdout: string,
  isError: boolean,
  plan: FilterPlan,
  savedIn?: string,
): FilteredOutput {
  const whole = (text: string): FilteredOutput => ({ text, cut: false });
  return safeApply(
    "filterBashOutput",
    () => {
      if (rawStdout === "") return whole("");
      // A failing build or test run is the output most likely to repeat a line
      // hundreds of times, and what runs on it is ERROR_FLOOR — not the user's
      // filter, and not even the ordinary floor; see its doc comment for why
      // colour survives here and nothing lossier does. The error renderers
      // print this string to the user verbatim, so it never has a tag.
      if (isError) return whole(applyPipeline(ERROR_FLOOR, rawStdout).body);
      // Already wrapped — don't double-wrap
      if (ALREADY_WRAPPED_RE.test(rawStdout)) return whole(rawStdout);
      // A read the lane leaves whole goes back as the command printed it. No
      // floor stage may touch it — not only the cap: `collapseRuns` folds a
      // run of blank lines and repeats an identical line as `line (×N)`,
      // `stripAnsi` edits bytes — and a file shown one byte off is a file the
      // model edits from a copy that is not the file, and one the read credit
      // cannot find.
      //
      // Matches alone are no file's text, and grouping them loses no line.
      const read = uncutRead(rawStdout, plan);
      if (read === "files") return whole(rawStdout);
      if (read === "diff") return whole(nameDiffFilesOnce(rawStdout));
      if (read === "matches") return whole(groupMatchLines(rawStdout) ?? rawStdout);

      // Ahead of the pipeline rather than a stage of it: from here on the
      // output is what is left, for the size of the cut and for the line counts
      // in the tag of a user's filter.
      const printed = dropNoise(rawStdout);
      // The user's filter for a command says all there is to say about it.
      const stdout = plan.filter ? printed : dropProgress(printed, plan.command);
      const result = applyPipeline(withGenericFloor(plan.filter, floorOptionsFor(stdout, plan)), stdout, {
        allowShortCircuit: !plan.isCompound,
        ...(savedIn !== undefined && { whole: { path: savedIn, lines: countLines(rawStdout) } }),
      });
      const cut = result.applied.includes("maxLines") || result.applied.includes("headTailLines");
      if (plan.filter) return { text: wrapStdoutWithMarkers(stdout, result), cut };
      // Two short lines folded into `x (×2)` are longer than they were.
      return { text: result.body.length < stdout.length ? result.body : stdout, cut };
    },
    whole(rawStdout),
  );
}

/** `filterBashOutput` for a caller whose output is never cut here (`callerBudgets`). */
export function applyBashFilterToStdout(rawStdout: string, isError: boolean, plan: FilterPlan): string {
  return filterBashOutput(rawStdout, isError, plan).text;
}
