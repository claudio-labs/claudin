/**
 * What a command prints that says nothing about the run. `filterBashOutput`
 * drops it from a successful result before the pipeline sees the text, so the
 * cut is sized on what is left, and nothing tells of it: nothing the model asked
 * for is missing.
 *
 * Deleting text is what the rest of the floor does not do (`floor.ts`), so a
 * rule takes only what the output says again, or a text it knows word for word.
 * Census of 2026-12-07..25 on a Mac, 8,083 Bash and 1,219 Git calls:
 *
 * - counts git redraws with `\r`, `Updating files:  12% (2715/22627)`: 79k
 *   chars, about 3k for each `git worktree add`.
 * - gh's hint to agents: 730 chars, 529 times, up to 34 in one session.
 *
 * And of 2026-12-07..2027-01-01, 17,394 Bash and 2,412 Git calls:
 *
 * - the columns and the bars of a diffstat: 209k.
 * - the repository in the link of every check that passed, half of the link.
 * - the header of a file's diff, which names the file three times: 77k.
 * - the refs of a fetch, each named twice: 66k.
 */
import stripAnsi from "strip-ansi";

/** A label and how far its count has come: `Updating files:  12% (34/567)`, `Rebasing (1/5)`. */
const COUNT_RE = /^(\D*)(?:\d+% )?\((\d+)\/(\d+)\)/;

/**
 * Whether `draw` is a count and nothing else, and `next` the same count at
 * least as far on, which then says all that `draw` said.
 *
 * Anything looser takes data with it. To a rule that compares draws with their
 * numbers aside, the rows of a CSV whose lines end in `\r` alone are redraws,
 * and so is `shard 1: 3 failed` in front of `shard 2: 0 failed`.
 */
function isOvertaken(draw: string, next = ""): boolean {
  const [count, label, done, total] = COUNT_RE.exec(draw) ?? [];
  const [, nextLabel, nextDone, nextTotal] = COUNT_RE.exec(next) ?? [];
  return (
    count === draw.trimEnd() &&
    label?.trimEnd() === nextLabel?.trimEnd() &&
    total === nextTotal &&
    Number(done) <= Number(nextDone)
  );
}

function dropOvertakenCounts(line: string): string {
  const draws = line.split("\r");
  return draws.filter((draw, i) => !isOvertaken(draw, draws[i + 1])).join("\r");
}

/**
 * What gh (since 2.107) prints to stderr about an open pull request whenever
 * `CLAUDECODE` is set, as it is for every command (`platform/shell/Shell.ts`): a
 * sentence, a `gh event listen` command, and five bullets its `--help` repeats.
 *
 * The command stays. Emptying the variable would silence the whole hint, but
 * the model does use it: 26 runs in the census, all after a hint.
 *
 * Both ends are matched word for word and only bullets may stand between
 * them, so a hint gh words another way comes back whole.
 */
const LISTEN_HINT_RE =
  /^hint: if you need to wait for this pull request to be reviewed, merged, or closed before continuing, use this instead of polling:\n +(gh event listen [^\n]+)\n(?: +- [^\n]*\n)*? +- See `gh event listen --help` for other event types\.$/gm;
const LISTEN_HINT = "hint: to wait for this pull request instead of polling: $1 (details in its --help)";

/** Blank lines ahead of the first word. A read keeps its own: they count towards the number of every line after. */
const LEADING_BLANK_LINES_RE = /^(?:[^\S\n]*\n)+/;

/** A file of a diffstat: its name, its count or what git says of a binary, and a bar. */
const STAT_ROW_RE = /^( \S.*?) +\| +(\d+|Bin\b.*?)(?: (\+?)\+*(-?)-*)?$/;
const STAT_TOTAL_RE = /^ \d+ files? changed(?:,|$)/;

/**
 * ` src/a.ts      |  12 ++++++++----` as ` src/a.ts | 12 +-`: the count says how
 * much, the signs which way. The total under the rows is what tells a diffstat
 * from any other table.
 */
function plainStats(lines: string[]): void {
  lines.forEach((line, total) => {
    if (!STAT_TOTAL_RE.test(line)) return;
    for (let i = total - 1; i >= 0; i--) {
      const [row, name, count, added = "", removed = ""] = STAT_ROW_RE.exec(lines[i]!) ?? [];
      if (row === undefined) return;
      lines[i] = `${name} | ${count} ${added}${removed}`.trimEnd();
    }
  });
}

/** A branch of a remote, when it has one name on both sides: `a1b2..c3d4  main  -> origin/main`. */
const FETCHED_REF_RE = /^( [ +*=!t-] (?:\[[^\]]+\]|[0-9a-f]+\.{2,3}[0-9a-f]+)) +(\S+) +-> [\w.-]+\/\2(?= |$)/;

/** Refs named once under `From <remote>`. What a push sent, under `To <remote>`, is read by the transcript. */
function nameFetchedRefsOnce(lines: string[]): void {
  let fetched = false;
  lines.forEach((line, i) => {
    if (line.startsWith("From ")) fetched = true;
    else if (line.startsWith("To ")) fetched = false;
    else if (fetched) lines[i] = line.replace(FETCHED_REF_RE, "$1 $2");
  });
}

/**
 * A row of `gh pr checks` that passed, `name  pass  5m48s  <link>`, with no word
 * of the check's own. Of its link the ids stay: after 11 of 177 such results
 * the model asked for the run or the job of a check that had passed.
 */
const PASSED_CHECK_RE =
  /^([^\t\n]+\t(?:pass|skipping)\t(?:0|(?:\d+[hms])+)\t)https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/(runs\/\d+\/job\/\d+)\t?$/gm;

/** A changed file's header. One that says more, a new mode or another name, has other lines in it. */
const DIFF_HEADER_RE =
  /^(diff --git a\/(.+) b\/\2)\nindex [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?\n--- a\/\2\t?\n\+\+\+ b\/\2\t?\n/gm;

const COLORED_DIFF_RE = /^\x1b\[[\d;]*mdiff --git /m;
/** Color the command asks for may be all that tells what changed, as in `--color-words`. */
const COLOR_ASKED_RE = /\s--(?:color|word-diff=color)/;

/**
 * A diff the model reads, with each file named once. Alone among these rules it
 * is safe there: a hunk's lines are never at the margin. One that only git's
 * config colored (`color.ui=always`) comes plain.
 */
export function plainDiff(text: string, command: string): string {
  const colored = COLORED_DIFF_RE.test(text) && !COLOR_ASKED_RE.test(command);
  return nameDiffFilesOnce(colored ? stripAnsi(text) : text);
}

function nameDiffFilesOnce(text: string): string {
  return text.replace(DIFF_HEADER_RE, "$1\n");
}

export function dropNoise(text: string): string {
  const lines = text.replace(LEADING_BLANK_LINES_RE, "").split("\n").map(dropOvertakenCounts);
  plainStats(lines);
  nameFetchedRefsOnce(lines);
  return nameDiffFilesOnce(lines.join("\n")).replace(PASSED_CHECK_RE, "$1$2").replace(LISTEN_HINT_RE, LISTEN_HINT);
}
