// What the filter may take out of a result: progress, repetition and drawing
// for a human eye. Never an answer, and never without saying where the rest is.
//
// Each answer below was lost on main on 2027-01-01, to a verdict, a cap, a
// strip or a rewrite a built-in filter kept for its command; the comparison
// with rtk and two audits found them. A `control` holds on main and must keep
// holding.
import { describe, expect, test } from "bun:test";
import { join } from "path";

import { useUserFilters } from "src/tools/shared/outputFilter/Bash/__testutils__/userFilters.js";
import { applyBashFilterToStdout, filterBashOutput, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { stripOutputMarkers } from "src/tools/shared/outputFilter/Bash/markers.js";

const SAMPLES = join(import.meta.dir, "__fixtures__", "samples");
const sample = (name: string): Promise<string> => Bun.file(join(SAMPLES, `${name}.txt`)).text();

/** What the model gets for `command` when it printed `printed`. */
const received = (command: string, printed: string, isError = false): string =>
  applyBashFilterToStdout(printed, isError, planBashFilter(command));

const lines = (count: number, line: (i: number) => string): string =>
  `${Array.from({ length: count }, (_, i) => line(i)).join("\n")}\n`;

describe("an answer reaches the model", () => {
  test.each<[why: string, command: string, printed: string, answer: string]>([
    ["container ids", "docker ps -aq", "3f2a9c1b7d10\n9be0c5f31a22\n77aa01d4ce55\n", "9be0c5f31a22"],
    ["the status line and headers", "curl -i http://x", 'HTTP/2 404\r\ncontent-type: application/json\r\n\r\n{"error":"nope"}\n', "HTTP/2 404"],
    ["headers alone", "curl -sI http://x", "HTTP/2 503\r\nretry-after: 30\r\n\r\n", "503"],
    ["rows of numbers", "curl http://x/data", "2026 10 3 42\n2026 11 4 43\n", "2026 10 3 42"],
    ["that nothing ran", "make test", "make: Nothing to be done for 'test'.\n", "Nothing to be done"],
    [
      "that no test matched",
      "cargo test parse_date",
      "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 25 filtered out; finished in 0.00s\n",
      "0 passed",
    ],
    [
      "the project that failed",
      "dotnet test | tail -5",
      "Failed!  - Failed:     1, Passed:    41, Skipped:     0\nPassed!  - Failed:     0, Passed:    12, Skipped:     0, Total: 12\n",
      "Failed:     1",
    ],
    [
      "the count of errors",
      "oxlint --silent | tail -5",
      "Found 2 warnings and 3 errors.\nFinished in 12ms on 40 files with 90 rules using 8 threads.\n",
      "3 errors",
    ],
    [
      "why a passing run failed",
      "pytest --cov-fail-under=90 | tail -20",
      "FAIL Required test coverage of 90% not reached. Total coverage: 71.20%\n======= 4 passed in 0.12s =======\n",
      "not reached",
    ],
    [
      "a tree of dependencies",
      "mvn dependency:tree",
      "[INFO] com.acme:app:jar:1.0\n[INFO] +- org.slf4j:slf4j-api:jar:2.0.9:compile\n[INFO] BUILD SUCCESS\n",
      "slf4j-api",
    ],
    [
      "what an apply outputs",
      "terraform apply -auto-approve",
      'Apply complete! Resources: 1 added, 0 changed, 0 destroyed.\n\nOutputs:\n\nlb_ip = "10.0.0.1"\n',
      "lb_ip",
    ],
    [
      "the files of a dry run",
      "rsync -avn src/ dst/",
      "a.ts\nb.ts\nsub/c.ts\n\nsent 250 bytes  received 50 bytes  600.00 bytes/sec\ntotal size is 8  speedup is 0.03 (DRY RUN)\n",
      "sub/c.ts",
    ],
    [
      "the coverage of every package",
      "go test -cover ./...",
      "ok  \tacme/a\t0.2s\tcoverage: 81.0% of statements\nok  \tacme/b\t0.3s\tcoverage: 12.5% of statements\n",
      "12.5%",
    ],
    ["tests that did not run", "bun test", " 40 pass\n 1 skip\n 2 todo\n 0 fail\nRan 43 tests across 3 files.\n", "1 skip"],
    [
      "the hooks that passed, when that is all there is",
      "pre-commit run --all-files",
      "trim trailing whitespace.................................................Passed\n",
      "Passed",
    ],
    ["sizes and dates", "ls -la dist", "total 200\n-rw-r--r--  1 viudes  staff   6798 Dec 30 23:21 cli.mjs\n", "6798"],
    // From the audits, one for each way a filter lost a line that is not above.
    [
      "the line a log was read for",
      "docker logs --tail 260 app",
      lines(260, (i) => (i === 130 ? "FATAL: out of connections" : `request ${i} handled`)),
      "FATAL: out of connections",
    ],
    [
      "which file changed mode",
      "git diff",
      "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
      "run.sh",
    ],
    [
      "why an app did not start",
      "./gradlew bootRun",
      "Web server failed to start. Port 8080 was already in use.\n\nAction:\n\nStop the process listening on port 8080.\n",
      "Port 8080 was already in use",
    ],
  ])("%s: %s", (_why, command, printed, answer) => {
    expect(received(command, printed)).toContain(answer);
  });

  test("a diff comes back whole: past 6,000 chars it was a table of counts, and past 15,000 other output is cut", () => {
    const diff = `diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,250 +1,250 @@\n${lines(250, (i) => `-const before${i} = ${i} // the value it had\n+const after${i} = ${i} // the value it has`)}`;
    expect(diff.length).toBeGreaterThan(20_000);
    for (const command of ["git diff", "git diff main -- a.ts", "git diff | cat", "git show HEAD", "cd /repo && git diff main HEAD -- a.ts ':!*.test.ts'"]) {
      const shown = received(command, diff);
      expect(shown).toContain("+const after125 = 125");
      expect(shown).not.toContain("omitted");
    }
  });

  test("the lines of a diff come back as they are in the file, whatever they look like", () => {
    const hunk = "@@ -1,4 +1,4 @@\n src/a.ts      | 12 ++++++------\n 1 file changed, 6 insertions(+)\n-Rebasing (1/5)\rRebasing (2/5)\n+Rebasing (2/5)\n";
    expect(received("git diff", `diff --git a/log.txt b/log.txt\n${hunk}`)).toContain(hunk);
  });

  test("a diff git was told to color comes back plain", () => {
    const plain = "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
    const colored = "\u001b[1mdiff --git a/a.ts b/a.ts\u001b[m\n\u001b[1mindex 1a2b3c4..5d6e7f8 100644\u001b[m\n\u001b[1m--- a/a.ts\u001b[m\n\u001b[1m+++ b/a.ts\u001b[m\n\u001b[36m@@ -1 +1 @@\u001b[m\n\u001b[31m-a\u001b[m\n\u001b[32m+\u001b[m\u001b[32mb\u001b[m\n";
    expect(received("git diff", colored)).toBe(plain);
    const escapes = plain.replace("+b", "+\u001b[31mb");
    expect(received("git diff", escapes)).toBe(escapes);
  });

  describe("a cut names the file with the whole output", () => {
    const shownOf = (printed: string): string => filterBashOutput(printed.trimEnd(), false, planBashFilter("./report.sh"), "/saved/all.txt").text;
    const row = (i: number): string => `row ${i} of an output nobody asked to cut`;

    test("with the lines that file has, and not those left of the noise", () => {
      expect(shownOf(`\n\n\n${lines(600, row)}`).match(/^….*$/gm)).toEqual(["…500 lines omitted… (all 603 in /saved/all.txt)"]);
    });

    test("once, where the first lines are missing", () => {
      const markers = shownOf(lines(600, (i) => (i === 300 ? "error: in the middle" : row(i)))).match(/^….*$/gm) ?? [];
      expect(markers.length).toBeGreaterThan(1);
      expect(markers[0]).toEndWith(" lines omitted… (all 600 in /saved/all.txt)");
      expect(markers.slice(1).join()).not.toContain("/saved");
    });
  });
});

describe("nothing hidden, nothing announced", () => {
  test.each<[why: string, command: string, printed: string]>([
    ["a file", "cat a.ts", "export const a = 1\n"],
    ["matches", "grep -n export a.ts b.ts | head -20", "a.ts:1:export const a = 1\nb.ts:1:export const b = 1\n"],
    ["a diff", "git --no-pager diff -- a.ts", "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n"],
    ["escapes taken out", "./report.sh", `${"\u001b[31mred\u001b[0m and \u001b[32mgreen\u001b[0m ".repeat(20)}\n`],
    ["a line said many times over", "./poll.sh", `${"still waiting for the server to answer\n".repeat(40)}up\n`],
  ])("%s: %s", (_why, command, printed) => {
    expect(received(command, printed)).not.toContain("<bash-output-");
  });

  test("two short lines are not folded into a longer one", () => {
    expect(received("./poll.sh", "ok\nok\n")).toBe("ok\nok\n");
  });

  test("progress of an install", async () => {
    const shown = received("pip install requests", await sample("pip-install"));
    expect(shown).toContain("Successfully installed");
    expect(shown).not.toContain("<bash-output-");
  });
});

describe("controls", () => {
  test.each<[name: string, command: string, gone: RegExp, kept: string]>([
    ["npm-install", "npm install", /looking for funding/, "found 0 vulnerabilities"],
    ["pnpm-install", "pnpm install", /^Progress: resolved 1, reused 0, downloaded 0, added 0$/m, "+ express 5.2.1"],
    ["yarn-install", "yarn add express", /Resolving packages/, "success Saved 47 new dependencies."],
    ["pip-install", "pip install requests", /^Collecting /m, "Successfully installed"],
    ["rubocop", "rubocop", /new in 1\.65/, "11 offenses detected"],
  ])("progress still goes: %s", async (name, command, gone, kept) => {
    const printed = await sample(name);
    expect(printed).toMatch(gone);
    const shown = received(command, printed);
    expect(shown).not.toMatch(gone);
    expect(shown).toContain(kept);
  });

  test("a failure comes back as printed, its progress too", async () => {
    const printed = `${await sample("npm-install")}npm error code E404\n`;
    expect(received("npm install", printed, true)).toBe(printed);
  });

  test("a file comes back byte for byte, whatever it looks like", () => {
    const file = `${"\n".repeat(4)}same\nsame\n\u001b[31mred\u001b[0m\n24 packages are looking for funding\n src/a.ts   | 12 ++++++------\n 1 file changed\n`;
    expect(stripOutputMarkers(received("cat notes.txt", file))).toBe(file);
  });

  test("JSON is never cut", () => {
    const json = `[\n${Array.from({ length: 900 }, (_, i) => `  {"id": ${i}, "name": "row ${i}"}`).join(",\n")}\n]\n`;
    expect(json.length).toBeGreaterThan(25_000);
    expect(received("./dump.sh", json)).toBe(json);
  });

  describe("a filter of the user's own keeps every power it has", () => {
    useUserFilters([
      { name: "deploy", matchCommand: "^deploy\\b", stripLinesMatching: ["^step "], maxLines: 20, headLines: 5, tailLines: 5 },
      { name: "check", matchCommand: "^check\\b", matchOutput: [{ pattern: "all good", message: "check: ok" }] },
      { name: "quiet", matchCommand: "^quiet\\b", stripLinesMatching: ["."], onEmpty: "quiet: nothing to report" },
      { name: "tests", matchCommand: "^jest\\b", stripLinesMatching: ["^Snapshots:"] },
    ]);

    test("it strips and cuts, and its tag says how much", () => {
      const shown = received("deploy prod", lines(200, (i) => (i % 2 ? `step ${i}` : `host ${i} is up`)));
      expect(shown).toMatch(/^<bash-output-filtered lines="10\/200" reduction="\d+%">host 0 is up\n/);
      expect(shown).toContain("lines omitted…");
      expect(shown).not.toContain("step 1\n");
    });

    test("its verdict and its word for an empty result stand in for the output", () => {
      expect(received("check all", `${"all good\n".repeat(30)}`)).toContain("check: ok");
      expect(received("quiet run", lines(30, (i) => `line ${i}`))).toContain("quiet: nothing to report");
    });

    test("for a command of the table, it alone says what is progress", () => {
      expect(received("jest", "  ✓ parses a date (3 ms)\nSnapshots:   0 total\nTests: 1 passed\n")).toBe("  ✓ parses a date (3 ms)\nTests: 1 passed\n");
    });
  });
});
