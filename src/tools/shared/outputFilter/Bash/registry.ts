import { SEMANTIC_NEUTRAL_COMMANDS } from "src/platform/bash/segments.js";
import { isGitStateGlue, wordsOf } from "src/tools/shared/outputFilter/Bash/fileReadShape.js";
import { builtInFilters } from "src/tools/shared/outputFilter/Bash/filters/index.js";
import {
  consumeExecutionPrefix,
  hasCompound,
  matchesAtomicCommand,
  splitTopLevelSegments,
  splitTrailingReducerPipe,
} from "src/tools/shared/outputFilter/Bash/pipeline.js";
import type { FilterSpec } from "src/tools/shared/outputFilter/Bash/types.js";
import { loadUserFilters } from "src/tools/shared/outputFilter/Bash/userFilters.js";

/** Strips sudo/time/nice prefixes, leading env assignments and runner prefixes
 * (npx, poetry run, pnpm dlx, …) — in any interleaving — so `sudo FOO=bar ls`
 * matches the `ls` filter and `poetry run pytest` matches the `pytest` filter. */
export function canonicalizeForMatching(command: string): string {
  const s = command.trim();
  return s.slice(consumeExecutionPrefix(s)).trim();
}

function findAtomicFilter(canon: string): FilterSpec | null {
  const userFilters = loadUserFilters();
  for (const filter of builtInFilters) {
    if (matchesAtomicCommand(filter, canon)) return filter;
  }
  for (const filter of userFilters) {
    if (matchesAtomicCommand(filter, canon)) return filter;
  }
  return null;
}

const WHITESPACE_RE = /\s+/;
/** Status or location, a line at most: `cd`, `pwd`, `test -d x`, `[ -f x ]`. */
const GLUE_COMMANDS: ReadonlySet<string> = new Set(["cd", "pwd", "test", "["]);

/**
 * A segment that runs nothing a spec would have to read past: `cd`, `pwd`, a
 * `test`, a bare assignment (which canonicalizes to nothing), `echo`,
 * `printf`, `true`, and the git state a model checks beside the real work
 * (`git status --porcelain`, `git branch --show-current`) — the shape the
 * diff specs splice back verbatim (`renderDiffTail`, `filters/git.ts`).
 */
function isGlueSegment(segCanon: string): boolean {
  if (segCanon === "") return true;
  const head = segCanon.split(WHITESPACE_RE, 1)[0] ?? "";
  if (GLUE_COMMANDS.has(head) || SEMANTIC_NEUTRAL_COMMANDS.has(head)) return true;
  if (head !== "git") return false;
  const words = wordsOf(segCanon);
  return words !== null && isGitStateGlue(words.slice(1));
}

/**
 * Returns the first matching filter (built-ins before user filters), or null if none match.
 *
 * For chained commands (`a && b`, `a; b`, `a || b`) we attempt a safe top-level split:
 * if every segment resolves to the *same* filter or is glue (`cd`, an assignment, `echo`),
 * we apply that single filter. This catches the common `cd X && cmd` pattern without
 * risking mis-filtering when verbs disagree. Pipes, subshells, backgrounding, and
 * control-flow keywords still bypass — they cannot be split safely.
 *
 * A segment of any other program bypasses too, since 2026-12-01: a spec's cap
 * was written for its own command's output, and applied to a chain it cut the
 * other segments' lines by a budget sized for something else — `du -sh src;
 * ls; python3 …; sed -n 1,60p f` took `du`'s 30+30. The chain gets the floor
 * and the read lane instead, like any chain the registry cannot attribute.
 */
export function findFilterForCommand(command: string): FilterSpec | null {
  const canon = canonicalizeForMatching(command);

  // `BASE | tail -N` / `BASE | cat` is a manual reducer the filter does better — resolve the
  // filter against BASE so the trailing pipe doesn't bypass it (see plan / pipeline helper).
  const reducer = splitTrailingReducerPipe(canon);
  if (reducer) return findFilterForCommand(reducer.base);

  if (hasCompound(canon)) {
    const segments = splitTopLevelSegments(canon);
    if (!segments) return null;
    let chosen: FilterSpec | null = null;
    for (const seg of segments) {
      const segCanon = canonicalizeForMatching(seg);
      const f = findAtomicFilter(segCanon);
      if (!f) {
        if (isGlueSegment(segCanon)) continue;
        return null; // a program no spec speaks for → bypass
      }
      if (chosen && chosen !== f) return null; // disagreement → bypass
      chosen = f;
    }
    return chosen;
  }

  return findAtomicFilter(canon);
}
