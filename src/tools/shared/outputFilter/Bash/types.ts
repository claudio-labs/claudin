import type { MatchOutputRule, ReplaceRule } from "src/tools/shared/outputFilter/types.js";

/** A filter of the user's own (`userFilters.ts`), or the floor (`floor.ts`). What
 * Claudin itself knows of a command is which of its lines are progress, and no
 * more (`progress.ts`). */
export interface FilterSpec {
  name: string;
  matchCommand: RegExp;
  matchCommandReject?: RegExp;
  stripAnsi?: boolean;
  replace?: ReplaceRule[];
  collapseRuns?: boolean;
  collapseDigitTemplates?: boolean | { minRun?: number };
  dedupGlobal?: boolean;
  matchOutput?: MatchOutputRule[];
  stripLinesMatching?: RegExp[];
  keepLinesMatching?: RegExp[];
  truncateLineAt?: number;
  headLines?: number;
  tailLines?: number;
  maxLines?: number;
  /** Neither a `maxLines` nor a head/tail cut touches a body of up to this
   * many chars, however many lines it is. Only the generic floor's one cut
   * sets it (`ONE_CUT_ABOVE_CHARS`, floor.ts). */
  cutAboveChars?: number;
  /** Lines a `maxLines` cut leaves where they stand instead of dropping them.
   * Only the generic floor sets it (`CLAUDIN_CAP_KEEP_PATHS`, floor.ts), and
   * being a function it is not expressible in the user-filter JSON. */
  keepLines?: KeepLines;
  /** A `maxLines` cut also leaves the lines around the first and last error
   * where they stand (`cutShape.ts`). Only the generic floor's one cut sets it
   * (`CLAUDIN_BASH_ONE_CUT`, floor.ts). */
  spareErrors?: boolean;
  /** A lossless whole-body reshape that runs LAST, on what the cuts left: one
   * that hoists a line's file into a header cannot run before a cut, which
   * could take the header and leave its lines under another file's. Null
   * declines. Only the generic floor sets it (`groupMatchLines`). */
  regroup?: (body: string) => string | null;
  onEmpty?: string;
}

/** What a `maxLines` cut spares, and how many lines it may spare before it
 * falls back to the plain head/tail cut. */
export interface KeepLines {
  readonly test: (line: string) => boolean;
  readonly max: number;
  /** The file a line tells of, or null. A cut's marker names the files of the
   * lines it took, or counts them past `max`. */
  readonly fileOf?: (line: string) => string | null;
}

export interface PipelineResult {
  readonly body: string;
  readonly applied: readonly string[];
  readonly shortCircuited: boolean;
  readonly reductionPct: number;
  /** Line count of the raw input — surfaced in the marker as concrete evidence the filter ran. */
  readonly originalLines: number;
  /** Line count of the filtered body — `lines="bodyLines/originalLines"` tells the model what it would have gotten raw. */
  readonly bodyLines: number;
}

/** What the command alone says about its output. */
export interface FilterPlan {
  readonly command: string;
  readonly filter: FilterSpec | null;
  /** True when the command that produced the output is compound (`a && b`, pipes, …).
   * The pipeline output then interleaves several commands, so `matchOutput`
   * short-circuits are unsafe — a "✓ up to date" sentinel from one segment would
   * silently swallow the other segments' output. Optional: absent means atomic. */
  readonly isCompound?: boolean;
  /** Set by a caller that budgets the result itself, so the filter must stop at
   * noise removal and leave every destructive stage alone.
   *
   * `GitTool` is the case this exists for: `runGitBatch` calls
   * `applyBashFilterToStdout` and then `budgetFilteredOutput`, which strips our
   * marker and applies its own diff/log budget — with a re-read delta lane
   * behind it that needs to see the same text every time. Letting the floor cap
   * the body first would make the delta lane diff against something it did not
   * produce, and would spend the cut twice. */
  readonly callerBudgets?: boolean;
}
