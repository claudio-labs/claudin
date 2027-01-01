// When the table of progress lines speaks for a command. What it takes out of
// real captures is in `reductionFloors.test.ts`.
import { describe, expect, test } from "bun:test";

import { dropProgress } from "src/tools/shared/outputFilter/Bash/progress.js";

const GREEN = "  ✓ parses a date (3 ms)\n  ✓ parses a time (1 ms)\n\nTests: 2 passed, 2 total\n";
const TOTAL = "\nTests: 2 passed, 2 total\n";

describe("dropProgress", () => {
  test.each([
    "jest",
    "npx jest src/date.test.ts",
    "CI=1 ./node_modules/.bin/jest",
    "cd app && npx jest",
    "cd app; pwd; echo '=== tests'; npx jest",
    "git status --short && jest",
  ])("the command alone, or beside what prints a label: %s", (command) => {
    expect(dropProgress(GREEN, command)).toBe(TOTAL);
  });

  // `✓` at the start of a line is how many a program says what it found, and a
  // step that prints a log prints the progress the model asked to see.
  test.each([
    ["another program in the chain", "jest; bun scripts/probe.ts"],
    ["a log read after the run that wrote it", "jest > run.log 2>&1; tail -5 run.log"],
    ["a program with no row", "bun scripts/probe.ts"],
    ["a script, whatever it runs", "npm test"],
    ["a pipe", "jest 2>&1 | tail -20"],
    ["a loop", "for f in a b; do jest $f; done"],
    ["a reporter the model chose", "jest --verbose"],
    ["a reporter the model chose", "vitest run --reporter=verbose"],
    ["a reporter the model chose", "playwright test --reporter list"],
    ["a command that only starts like it", "jestify"],
  ])("as printed: %s: %s", (_why, command) => {
    expect(dropProgress(GREEN, command)).toBe(GREEN);
  });

  test("every step that has a row is spoken for by its own", () => {
    const printed = `24 packages are looking for funding\n  run \`npm fund\` for details\nfound 0 vulnerabilities\n${GREEN}`;
    expect(dropProgress(printed, "npm ci && npx jest")).toBe(`found 0 vulnerabilities\n${TOTAL}`);
  });

  test("a label the command spells out is not progress", () => {
    expect(dropProgress(`${GREEN}✓ all green\n`, "jest && echo '✓ all green'")).toBe(`${TOTAL}✓ all green\n`);
  });

  test("progress alone comes back as printed", () => {
    const printed = "  ✓ parses a date (3 ms)\n\n";
    expect(dropProgress(printed, "jest")).toBe(printed);
  });

  test("a colour in front of a line does not hide it", () => {
    expect(dropProgress("\u001b[32m  ✓\u001b[39m parses a date\n\u001b[1mTests: 1 passed\u001b[22m\n", "jest")).toBe("Tests: 1 passed\n");
  });

  // What looks most like progress and is not.
  test.each([
    ["cargo build", "   Compiling app v0.1.0 (/repo/app)\nwarning: unused import\n"],
    ["gradle test", "> Task :app:test UP-TO-DATE\nBUILD SUCCESSFUL in 1s\n"],
    ["pip install .", "Collected nothing new\nSuccessfully installed app-1.0\n"],
    ["go test ./...", "?   \tacme/a\t[no test files]\nok  \tacme/b\t0.3s\n"],
    ["pre-commit run", "check yaml...........................(no files to check)Skipped\n"],
    ["docker build .", "#7 [2/4] RUN npm ci\n#7 4.123 added 500 packages\n"],
    ["pytest -v", "tests/test_a.py::test_one PASSED   [100%]\n"],
    ["terraform state list", "aws_instance.web\n"],
  ])("%s keeps its answer", (command, printed) => {
    expect(dropProgress(printed, command)).toBe(printed);
  });
});
