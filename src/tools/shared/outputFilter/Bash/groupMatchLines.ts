/**
 * Hoists the repeated `path:` prefix out of grep/ripgrep-shaped output.
 *
 *   src/a.ts:12:const x = 1          --- src/a.ts ---
 *   src/a.ts:40:const y = 2    →     12:const x = 1
 *   src/b.ts:7:const z = 3           40:const y = 2
 *                                    src/b.ts:7:const z = 3
 *
 * Nothing is lost and nothing moves, which is what earns it a place among the
 * lossless stages rather than beside the cap. The regroup is the Grep tool's
 * own (`compactGrepOutput`), one run of a file's lines at a time. What a Bash
 * result needs on top of it is here: whether what stands before a number is a
 * file at all, since any program may have printed the line.
 *
 * ## Why it is triggered by the OUTPUT and not by the command
 *
 * The obvious home for this is the `grep-rg` spec, and that is where it is
 * worth almost nothing. `scripts/bench/tokens/measure-bash-filter-replay.test.ts`
 * computes the reason on its `grep-rg routing` line rather than asserting it
 * here: over 19,060 recorded Bash calls, 690 route to `grep-rg` and **75.2% of
 * them print no `path:` prefix at all** — a grep of a single file, or of piped
 * stdin, has nothing to hoist — which leaves the arm at 0.14%. The traffic that
 * does carry prefixes arrives as `cmd | grep foo` and `cd x && rg …`, which the
 * registry bypasses by construction. So the trigger has to be the shape of the
 * body.
 *
 * ## Why it goes run by run
 *
 * It used to decline the whole body on the first line it could not account
 * for, and a `grep …; echo …; grep …` chain nearly always has one: over the
 * results of 2026-12-07..25, going run by run takes 153k chars that
 * all-or-nothing had left. It also gathered a file's lines under one header,
 * past the lines between them, and dropped the blank ones.
 *
 * It runs after the cut; `FilterSpec.regroup` says why.
 */
import { compactGrepOutput } from "src/agent/tools/toolResultCompaction/grep.js";

/**
 * A file has a slash or an extension. A bare number (`grep -n | grep -n`), a
 * clock (`09-28T04`), and a shell speaking for itself (`(eval):1: command not
 * found`, which the cut has to recognise) have neither. `Makefile:12:` has
 * neither too, and is left as it was printed.
 */
const NAMES_A_FILE_RE = /[/\\]|\.[A-Za-z][\w-]*$/;
/**
 * A space, a quote or a brace before the number is prose or JSON: `2026/12/23 11:45:05 ERROR`,
 * `{"at":"…T20:05:34Z"`. A sign in front is a diff's, and belongs on its line.
 */
const NOT_A_PATH_RE = /^[-+]|[\s"'`{}]/;
/** More than a path holds. It also keeps one long line from being read again at every number in it. */
const MAX_PATH_CHARS = 1024;

/**
 * RocksDB and LevelDB open a log line with `2026/12/23-11:45:05.342183`, which
 * offers the file `2026/12/23-11` at line 45. A split whose path ends in the
 * hour and whose "line" is the minute is dropped, while a match line in a log
 * file keeps its real `app.log:12:`. A date needs no such rule: split at its
 * dashes it reads as context, and a file earns a header with a match alone.
 */
const CLOCK_PATH_TAIL_RE = /\D\d{1,2}$/;
const CLOCK_REST_RE = /^\d{2}:\d{2}(?!\d)/;

function isClockSplit(path: string, rest: string): boolean {
  return CLOCK_PATH_TAIL_RE.test(path) && CLOCK_REST_RE.test(rest);
}

function isMatchPath(path: string, rest: string): boolean {
  return (
    path.length <= MAX_PATH_CHARS &&
    NAMES_A_FILE_RE.test(path) &&
    !NOT_A_PATH_RE.test(path) &&
    !isClockSplit(path, rest)
  );
}

/** The body with each run of one file's lines under a `--- path ---` header, or null when no run pays for one. */
export function groupMatchLines(body: string): string | null {
  return compactGrepOutput(body, isMatchPath)?.body ?? null;
}
