import { describe, expect, test } from "bun:test";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { dropNoise } from "src/tools/shared/outputFilter/Bash/noise.js";

/** `git worktree add` over a big tree, as the census recorded it: one line, a draw per percent. */
const CHECKOUT = `${Array.from({ length: 100 }, (_, i) => `Updating files: ${String(i + 1).padStart(3)}% (${(i + 1) * 226}/22600)`).join("\r")}\rUpdating files: 100% (22600/22600), done.`;

const run = (command: string, stdout: string, isError = false, callerBudgets = false): string =>
  applyBashFilterToStdout(stdout, isError, planBashFilter(command, { callerBudgets }));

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

describe("a diffstat drawn for a terminal", () => {
  const STAT = [
    " src/tools/shared/outputFilter/Bash/floor.ts |  39 +++++++++++++++++++++--------------------",
    " src/index.ts                                |  12 ++++++++++++",
    " docs/old.md                                 | 120 ------------------------------------------",
    " .../{e74c684.svg => 29ea236.svg}            |   4 +-",
    " run.sh                                      |   0",
    " logo.png                                    | Bin 0 -> 12034 bytes",
    " 6 files changed, 32 insertions(+), 139 deletions(-)",
    "",
  ].join("\n");
  const PLAIN = [
    " src/tools/shared/outputFilter/Bash/floor.ts | 39 +-",
    " src/index.ts | 12 +",
    " docs/old.md | 120 -",
    " .../{e74c684.svg => 29ea236.svg} | 4 +-",
    " run.sh | 0",
    " logo.png | Bin 0 -> 12034 bytes",
    " 6 files changed, 32 insertions(+), 139 deletions(-)",
    "",
  ].join("\n");

  test("keeps each file, its count and its signs", () => {
    expect(dropNoise(STAT)).toBe(PLAIN);
  });

  test("wherever it stands: after a merge's own lines, once for each commit of a log", () => {
    expect(dropNoise(`Updating c9f4bc6e..b694e950\nFast-forward\n${STAT} create mode 100644 src/index.ts\n`)).toBe(
      `Updating c9f4bc6e..b694e950\nFast-forward\n${PLAIN} create mode 100644 src/index.ts\n`,
    );
    expect(dropNoise(`1111111 one\n${STAT}2222222 two\n${STAT}`)).toBe(`1111111 one\n${PLAIN}2222222 two\n${PLAIN}`);
  });

  // The total is what says the lines over it are a diffstat.
  test.each([
    ["a table whose last column is a number", " name    | qty\n---------+-----\n alice   |  12\n bob     |   3\n(2 rows)\n"],
    ["a diffstat cut before its total", STAT.split("\n").slice(0, 3).join("\n")],
    ["a total with other lines over it", "| a   |  1 |\n| b   |  2 |\n 1 file changed, 1 insertion(+)\n"],
  ])("%s stays as printed", (_, text) => {
    expect(dropNoise(text)).toBe(text);
  });
});

describe("the links of checks that passed", () => {
  const IDS = "runs/50046929789/job/154283243474";
  const JOB = `https://github.com/o/r/actions/${IDS}`;

  test("come down to their ids, with everything about a check that did not pass kept", () => {
    expect(
      dropNoise(
        `unit\tpass\t5m48s\t${JOB}\t\ndocs\tskipping\t0\t${JOB}\t\ne2e\tfail\t1m2s\t${JOB}\t\nlint\tpending\t0\t${JOB}\t\nold\tcancel\t3s\t${JOB}\t\n`,
      ),
    ).toBe(
      `unit\tpass\t5m48s\t${IDS}\ndocs\tskipping\t0\t${IDS}\ne2e\tfail\t1m2s\t${JOB}\t\nlint\tpending\t0\t${JOB}\t\nold\tcancel\t3s\t${JOB}\t\n`,
    );
  });

  test.each([
    ["a check with something to say", `codecov/patch\tpass\t0\t${JOB}\t80% of diff hit\n`],
    ["a check of another site", "Vercel\tpass\t0\thttps://vercel.com/o/r/5Yb2\t\n"],
    ["a table of another program", `home\tpass\tr2\t${JOB}\n`],
  ])("%s stays as printed", (_, text) => {
    expect(dropNoise(text)).toBe(text);
  });
});

describe("the header of a file's diff", () => {
  const HUNK = "@@ -1,2 +1,2 @@ import x\n keep\n-old\n+new\n";
  const header = (path: string): string => `diff --git a/${path} b/${path}\nindex 1a2b3c4d5..6e7f8a9b0 100644\n--- a/${path}\n+++ b/${path}\n`;

  test("names its file once", () => {
    expect(dropNoise(`${header("src/a.ts")}${HUNK}${header("src/b.ts")}${HUNK}`)).toBe(
      `diff --git a/src/a.ts b/src/a.ts\n${HUNK}diff --git a/src/b.ts b/src/b.ts\n${HUNK}`,
    );
  });

  test.each([
    ["a new file", `diff --git a/n.ts b/n.ts\nnew file mode 100644\nindex 0000000..6e7f8a9\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+x\n`],
    ["a deleted file", `diff --git a/n.ts b/n.ts\ndeleted file mode 100644\nindex 6e7f8a9..0000000\n--- a/n.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`],
    ["a rename", `diff --git a/a.ts b/b.ts\nsimilarity index 90%\nrename from a.ts\nrename to b.ts\nindex 1a2b3c4..6e7f8a9 100644\n--- a/a.ts\n+++ b/b.ts\n${HUNK}`],
    ["a change of mode", "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n"],
    ["a binary file", "diff --git a/x.png b/x.png\nindex 1a2b3c4..6e7f8a9 100644\nBinary files a/x.png and b/x.png differ\n"],
    ["a diff inside a diff", `@@ -1,4 +1,4 @@\n${header("src/a.ts").replace(/^/gm, "+").slice(0, -1)}`],
  ])("%s keeps its header whole", (_, text) => {
    expect(dropNoise(text)).toBe(text);
  });
});

describe("the refs of a fetch", () => {
  const FETCH = [
    "From https://github.com/o/r",
    " * branch                  main       -> FETCH_HEAD",
    "   a93f9520c1..3227d36761  main       -> origin/main",
    " * [new branch]            feat/x     -> origin/feat/x",
    " + 51835b7e20...a3d85e2ab2 fix/y      -> origin/fix/y  (forced update)",
    " - [deleted]               (none)     -> origin/gone",
    " * [new tag]               v1.2.11    -> v1.2.11",
    " * [new branch]            a          -> origin/b",
    "",
  ].join("\n");

  test("are named once where both names are the same", () => {
    expect(dropNoise(FETCH)).toBe(
      [
        "From https://github.com/o/r",
        " * branch                  main       -> FETCH_HEAD",
        "   a93f9520c1..3227d36761 main",
        " * [new branch] feat/x",
        " + 51835b7e20...a3d85e2ab2 fix/y  (forced update)",
        " - [deleted]               (none)     -> origin/gone",
        " * [new tag]               v1.2.11    -> v1.2.11",
        " * [new branch]            a          -> origin/b",
        "",
      ].join("\n"),
    );
  });

  test("a ref fetched into a branch of ours keeps both its names", () => {
    const head = "From https://github.com/o/r\n * [new branch]      topic      -> topic\n";
    expect(dropNoise(`${head} * [new branch]      topic      -> origin/topic\n`)).toBe(`${head} * [new branch] topic\n`);
  });

  // The collapsed transcript reads the pushed branch off this line, and a
  // push can send `b` to `a/b`.
  test.each([
    ["a push", "To https://github.com/o/r\n * [new branch]      feat/x -> feat/x\n   1a2b3c4..5d6e7f8  b -> a/b\n"],
    ["a push after a fetch", "From https://github.com/o/r\nTo https://github.com/o/r\n   1a2b3c4..5d6e7f8  b -> a/b\n"],
    ["a listing of links", "lrwxr-xr-x  1 me  staff  9 Jan  1 10:00 main -> origin/main\n"],
    ["a ref line with no fetch over it", "   a93f9520c1..3227d36761  main       -> origin/main\n"],
  ])("%s stays as printed", (_, text) => {
    expect(dropNoise(text)).toBe(text);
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

  test("after the progress, which leaves a blank line where a banner was", () => {
    expect(run("bun test", "bun test v1.5.0 (9f27a12)\n\na.test.ts:\n(pass) adds [0.11ms]\n\n 1 pass\n")).toBe("a.test.ts:\n\n 1 pass\n");
  });

  test("a Git result too, whose caller budgets what comes back", () => {
    expect(run("git worktree add ../x", `${CHECKOUT}\n`, false, true)).toBe("Updating files: 100% (22600/22600), done.\n");
  });

  test("not a failing one: its output is all the model has to go by", () => {
    expect(run("git worktree add ../x", `${CHECKOUT}\n`, true)).toBe(`${CHECKOUT}\n`);
  });

  test("not a file the model asked to read", () => {
    expect(run("cat fetch.log", `${CHECKOUT}\n`)).toBe(`${CHECKOUT}\n`);
  });

  test("a diff the model asked to read too, as no file is shown by it", () => {
    const diff = "diff --git a/a.ts b/a.ts\nindex 1a2b3c4..6e7f8a9 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
    expect(run("git --no-pager diff -- a.ts", diff)).toContain("diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n");
    expect(run("cat a.ts; git --no-pager diff -- a.ts", diff)).toContain(diff);
  });
});
