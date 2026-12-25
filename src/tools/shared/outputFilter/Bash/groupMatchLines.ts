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
 * It runs after the cut (`FilterSpec.regroup`). Before it, a cut could take a
 * header and leave its lines to be read under another file's.
 */
import { compactGrepOutput } from "src/agent/tools/toolResultCompaction/grep.js";

/**
 * A file has a slash or an extension. A bare number (`grep -n | grep -n`), a
 * clock (`09-28T04`), and a shell speaking for itself (`(eval):1: command not
 * found`, which the cut has to recognise) have neither. `Makefile:12:` has
 * neither too, and is left as it was printed.
 */
const NAMES_A_FILE_RE = /[/\\]|\.[A-Za-z][\w-]*$/;
/** A space, a quote or a brace before the number is prose or JSON: `2026/12/23 11:45:05 ERROR`, `{"at":"…T20:05:34Z"`. */
const NOT_A_PATH_CHAR_RE = /[\s"'`{}]/;

/**
 * A clock or a date is not a path and a line number, even behind a slash:
 * `log/2026-09-28 …` offers the file `log/2026` at line 9. A split whose path
 * ends in the hour (or the year) and whose "line" is the minute (or the month)
 * is dropped, while a match line in a log file keeps its real `app.log:12:`.
 */
const CLOCK_PATH_TAIL_RE = /(?:^|\D)\d{1,2}$/;
const CLOCK_REST_RE = /^\d{2}:\d{2}(?!\d)/;
const DATE_PATH_TAIL_RE = /(?:^|\D)\d{4}$/;
const DATE_REST_RE = /^\d{2}-\d{2}(?!\d)/;

function isTimestampSplit(path: string, rest: string): boolean {
  return (
    (CLOCK_PATH_TAIL_RE.test(path) && CLOCK_REST_RE.test(rest)) ||
    (DATE_PATH_TAIL_RE.test(path) && DATE_REST_RE.test(rest))
  );
}

function isMatchPath(path: string, rest: string): boolean {
  return NAMES_A_FILE_RE.test(path) && !NOT_A_PATH_CHAR_RE.test(path) && !isTimestampSplit(path, rest);
}

/** The body with each run of one file's lines under a `--- path ---` header, or null when no run pays for one. */
export function groupMatchLines(body: string): string | null {
  return compactGrepOutput(body, isMatchPath)?.body ?? null;
}
