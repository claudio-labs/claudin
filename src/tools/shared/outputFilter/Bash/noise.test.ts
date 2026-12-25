import { describe, expect, test } from "bun:test";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { dropNoise } from "src/tools/shared/outputFilter/Bash/noise.js";

/** `git worktree add` over a big tree, as the census recorded it: one line, a draw per percent. */
const CHECKOUT = `${Array.from({ length: 100 }, (_, i) => `Updating files: ${String(i + 1).padStart(3)}% (${(i + 1) * 226}/22600)`).join("\r")}\rUpdating files: 100% (22600/22600), done.`;

const run = (command: string, stdout: string, isError = false, callerBudgets = false): string =>
  applyBashFilterToStdout(stdout, isError, planBashFilter(command, { allowRewrite: false, callerBudgets }));

/** What gh 2.107.0 prints to stderr for an open pull request when `CLAUDECODE` is set. */
const LISTEN =
  "gh event listen --resource https://github.com/cli/cli/pull/15446 --event com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1";
const GH_HINT = [
  "hint: if you need to wait for this pull request to be reviewed, merged, or closed before continuing, use this instead of polling:",
  `    ${LISTEN}`,
  "  - It prints the first event as a JSON line on stdout and exits; run it again to wait for the next one.",
  "  - Add `--timeout` to stop waiting after a while, for example `--timeout 30m`; it then exits with status 8.",
  "  - Events carry no details; read the pull request to see what changed.",
  "  - It misses changes made before it starts, so read the pull request once it is running.",
  "  - See `gh event listen --help` for other event types.",
].join("\n");
const GH_HINT_FOLDED = `hint: to wait for this pull request instead of polling: ${LISTEN} (details in its --help)`;

describe("gh's hint to agents", () => {
  test("comes down to the command it suggests", () => {
    expect(dropNoise(`${GH_HINT}\n{"state":"OPEN"}\n`)).toBe(`${GH_HINT_FOLDED}\n{"state":"OPEN"}\n`);
  });

  test("wherever it lands in the output, and each time", () => {
    expect(dropNoise(`a\n${GH_HINT}\nb\n${GH_HINT}`)).toBe(`a\n${GH_HINT_FOLDED}\nb\n${GH_HINT_FOLDED}`);
  });

  test("never takes a list the command printed right after it", () => {
    const body = "  - a first item of the PR body\n  - a second one";
    expect(dropNoise(`${GH_HINT}\n${body}`)).toBe(`${GH_HINT_FOLDED}\n${body}`);
  });

  test("stays whole when gh words it another way or something is printed inside it", () => {
    const reworded = GH_HINT.replace("  - See `gh event listen --help` for other event types.", "  - Read the manual.");
    const interrupted = GH_HINT.replace("  - Events carry no details", "error: HTTP 502\n  - Events carry no details");
    expect(dropNoise(reworded)).toBe(reworded);
    expect(dropNoise(interrupted)).toBe(interrupted);
  });

  // The checks variant says that one event is not the end of CI, which the command alone does not.
  test("stays whole when it is about the checks", () => {
    const checks = GH_HINT.replace("for this pull request to be reviewed, merged, or closed", "for the checks of this pull request to finish");
    expect(dropNoise(checks)).toBe(checks);
  });
});

describe("a count redrawn with \\r", () => {
  test("only its last draw is kept", () => {
    expect(dropNoise(`Preparing worktree\n${CHECKOUT}\nHEAD is now at a7e313de\n`)).toBe(
      "Preparing worktree\nUpdating files: 100% (22600/22600), done.\nHEAD is now at a7e313de\n",
    );
    expect(dropNoise("Rebasing (1/2)\rRebasing (2/2)\rSuccessfully rebased.")).toBe("Rebasing (2/2)\rSuccessfully rebased.");
  });

  test("an error printed between two draws stays, which a terminal would lose", () => {
    const line = "Updating files:  45% (9/20)\rerror: unable to write file src/a.ts\rUpdating files:  46% (10/20)";
    expect(dropNoise(line)).toBe(line);
  });

  // Matching draws that look alike, numbers aside, took all of these.
  test.each([
    ["rows of a file whose lines end in a carriage return alone", "id,qty\r1,10\r2,20\r3,30"],
    ["results with no count", "shard 1: 3 failed\rshard 2: 0 failed\rshard 3: 0 failed"],
    ["errors", "Segmentation fault: 11\rSegmentation fault: 11"],
    ["a count with something to say", "api (1/3): 3 failed\rapi (2/3): 0 failed\rapi (3/3): 0 failed"],
    ["counts of different things", "lint (1/2)\rtypes (2/2)\rsuite 1 (3/5)\rsuite 2 (5/5)"],
    ["counts out of different totals", "passed (3/5)\rpassed (4/9)"],
    ["a count that goes back", "score (5/5)\rscore (2/5)"],
  ])("%s all stay", (_, line) => {
    expect(dropNoise(line)).toBe(line);
  });

  test("CRLF line ends are left alone", () => {
    expect(dropNoise("one\r\n\r\ntwo\r\n")).toBe("one\r\n\r\ntwo\r\n");
    expect(dropNoise("Rebasing (1/2)\rRebasing (2/2)\r\n")).toBe("Rebasing (2/2)\r\n");
  });
});

describe("where the noise is dropped", () => {
  test("gh's hint too, on every caller that shows a successful result", () => {
    expect(run("gh pr view 7 | jq .state", `${GH_HINT}\nOPEN\n`)).toBe(`${GH_HINT_FOLDED}\nOPEN\n`);
    expect(run("gh pr view 7", `${GH_HINT}\nOPEN\n`, false, true)).toBe(`${GH_HINT_FOLDED}\nOPEN\n`);
    expect(run("gh pr view 7", `${GH_HINT}\nHTTP 502\n`, true)).toBe(`${GH_HINT}\nHTTP 502\n`);
  });

  test("a successful result, with no marker for it", () => {
    expect(run("make fetch", `${CHECKOUT}\nok\n`)).toBe("Updating files: 100% (22600/22600), done.\nok\n");
  });

  test("a Git result too, whose caller budgets what comes back", () => {
    expect(run("git worktree add ../x", `${CHECKOUT}\n`, false, true)).toBe("Updating files: 100% (22600/22600), done.\n");
  });

  test("not a failing one: its output is all the model has to go by", () => {
    expect(run("git worktree add ../x", `${CHECKOUT}\n`, true)).toBe(`${CHECKOUT}\n`);
  });

  test("not a file the model asked to read", () => {
    expect(run("cat fetch.log", `${CHECKOUT}\n`)).toBe(`<bash-output-read>${CHECKOUT}\n</bash-output-read>`);
  });
});
