/**
 * What a command prints that says nothing about the run. `applyBashFilterToStdout`
 * drops it from a successful result before the pipeline sees the text, so the
 * cut and the marker are sized on what is left, and there is no marker for it:
 * nothing the model asked for is missing.
 *
 * Deleting text is what the rest of the floor does not do (`floor.ts`), so a
 * rule takes only what the output says again, or a text it knows word for word.
 * Census of 2026-12-07..25 on a Mac, 8,083 Bash and 1,219 Git calls:
 *
 * - counts git redraws with `\r`, `Updating files:  12% (2715/22627)`: 79k
 *   chars, about 3k for each `git worktree add`.
 * - gh's hint to agents: 730 chars, 529 times, up to 34 in one session.
 */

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

export function dropNoise(text: string): string {
  return text
    .replace(LEADING_BLANK_LINES_RE, "")
    .split("\n")
    .map(dropOvertakenCounts)
    .join("\n")
    .replace(LISTEN_HINT_RE, LISTEN_HINT);
}
