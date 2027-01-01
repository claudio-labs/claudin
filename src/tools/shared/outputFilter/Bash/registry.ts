import { SEMANTIC_NEUTRAL_COMMANDS } from "src/platform/bash/segments.js";
import { isStatusGlue, wordsOf } from "src/tools/shared/outputFilter/Bash/fileReadShape.js";
import { withFloorCap } from "src/tools/shared/outputFilter/Bash/floor.js";
import { matchesAtomicCommand, parseBashCommand, splitTopLevelSegments } from "src/tools/shared/outputFilter/Bash/pipeline.js";
import type { FilterSpec } from "src/tools/shared/outputFilter/Bash/types.js";
import { loadUserFilters } from "src/tools/shared/outputFilter/Bash/userFilters.js";

/** A command without what runs it: sudo/time/nice, env assignments and runners (npx, poetry run, pnpm dlx, …), in any interleaving. */
export function canonicalizeForMatching(command: string): string {
  return parseBashCommand(command).command;
}

/** The steps of a chain (`a && b; c`), each canonicalized: one for a command alone, null for what cannot be split safely (`splitTopLevelSegments`). */
export function stepsOf(command: string): string[] | null {
  return splitTopLevelSegments(canonicalizeForMatching(command))?.map(canonicalizeForMatching) ?? null;
}

const WHITESPACE_RE = /\s+/;

/**
 * A segment that prints nothing beside another's output but a line of state:
 * `cd`, `pwd`, a `test`, a bare assignment (which canonicalizes to nothing),
 * `echo`, `printf`, `true`, and the git state a model checks beside the real
 * work (`git status --porcelain`, `git branch --show-current`). The status half
 * is `isStatusGlue`, which the read lane reads too.
 */
export function isGlueSegment(segCanon: string): boolean {
  if (segCanon === "") return true;
  const head = segCanon.split(WHITESPACE_RE, 1)[0] ?? "";
  if (head === "cd" || SEMANTIC_NEUTRAL_COMMANDS.has(head)) return true;
  const words = wordsOf(segCanon);
  return words !== null && isStatusGlue(words);
}

/**
 * The user's filter for `command` (`userFilters.ts`), the first that matches, or null.
 *
 * For chained commands (`a && b`, `a; b`, `a || b`) we attempt a safe top-level split:
 * if every segment that a spec speaks for resolves to the *same* filter, we apply that
 * single filter. This catches the common `cd X && cmd` pattern without risking
 * mis-filtering when verbs disagree. Pipes, subshells, backgrounding, and
 * control-flow keywords still bypass — they cannot be split safely.
 *
 * A segment of another program that is not glue (`source …`, `mkdir -p out`,
 * `python3 report.py`) keeps the spec but costs it its own cap, since
 * 2026-12-01: the chain gets the floor's cut in its place (`withFloorCap`).
 * The glue list only answers "is another program in the chain", so a segment
 * it misreads costs a cap swap, never the spec.
 */
export function findFilterForCommand(command: string): FilterSpec | null {
  const steps = stepsOf(command);
  if (!steps) return null;
  let chosen: FilterSpec | null = null;
  let otherProgram = false;
  for (const step of steps) {
    const filter = loadUserFilters().find((candidate) => matchesAtomicCommand(candidate, step));
    if (!filter) {
      if (!isGlueSegment(step)) otherProgram = true;
      continue;
    }
    if (chosen && chosen !== filter) return null; // disagreement → bypass
    chosen = filter;
  }
  if (!chosen || steps.length === 1) return chosen;
  // A verdict on its own command's output would stand in for the other steps' too.
  if (chosen.matchOutput) chosen = { ...chosen, matchOutput: undefined };
  return otherProgram ? withFloorCap(chosen) : chosen;
}
