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
 * result needs on top of it is here: whether a search printed match lines at
 * all, and whether what stands before a number is a file.
 *
 * ## Why it reads the output, and what it asks of the command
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
 * All it asks of the command is a search with `-n` somewhere in it
 * (`printsMatchLines`). A `path:12:` out of any other command is a linter's
 * diagnostic, or the text of a file that holds such lines, and the model edits
 * from that text. Over the results of 2026-12-07..25 the question costs 4% of
 * what the grouping takes.
 *
 * ## Why it goes run by run
 *
 * It used to decline the whole body on the first line it could not account
 * for, and a `grep …; echo …; grep …` chain nearly always has one: over those
 * same results, going run by run takes 144k chars that all-or-nothing had left.
 * It also gathered a file's lines under one header, past the lines between
 * them, and dropped the blank ones.
 *
 * It runs before the cut, which keeps every line that names a file (`floor.ts`):
 * a long search loses matches from its middle, never the names of its files.
 */
import { compactGrepOutput } from "src/agent/tools/toolResultCompaction/grep.js";

/** A search told to number its lines: `grep -rn`, `git grep -n`, `rg --line-number`. */
const NUMBERED_SEARCH_RE =
  /\b(?:e|f)?(?:grep|rg|ag|ack)\b(?:[^|;&\n'"]|'[^']*'|"[^"]*")*?\s(?:-\w*n|--line-number\b)/;

/** Whether `command` holds a search that prints `path:12:` in front of a match. */
export function printsMatchLines(command: string): boolean {
  return NUMBERED_SEARCH_RE.test(command);
}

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

function isMatchPath(path: string): boolean {
  return path.length <= MAX_PATH_CHARS && NAMES_A_FILE_RE.test(path) && !NOT_A_PATH_RE.test(path);
}

/** The body with each run of one file's lines under a `--- path ---` header, or null when no run pays for one. */
export function groupMatchLines(body: string): string | null {
  return compactGrepOutput(body, isMatchPath)?.body ?? null;
}

/** What names a file at the start of a line: a header made here, or a match line. */
const NAMED_FILE_RE = /^--- (.+) ---$|^(.+?):\d+:/;

/** The file a line of a search names, or null when it names none. */
export function matchedFile(line: string): string | null {
  const m = NAMED_FILE_RE.exec(line);
  const path = m?.[1] ?? m?.[2];
  return path !== undefined && isMatchPath(path) ? path : null;
}
