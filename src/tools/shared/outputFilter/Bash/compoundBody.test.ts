/**
 * What happens to the OUTPUT of a chain, where nothing says which step printed
 * which line: no step's lines may be lost to what the filter knows of another.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import stripAnsi from "strip-ansi";

import { useUserFilters } from "src/tools/shared/outputFilter/Bash/__testutils__/userFilters.js";
import { ONE_CUT_ABOVE_CHARS } from "src/tools/shared/outputFilter/Bash/floor.js";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { stripOutputMarkers } from "src/tools/shared/outputFilter/Bash/markers.js";
import { dropNoise } from "src/tools/shared/outputFilter/Bash/noise.js";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";

const SAMPLES_DIR = resolve(import.meta.dir, "__fixtures__/samples");
const CAPTURES = readdirSync(SAMPLES_DIR).filter((name) => name.endsWith(".txt")).map((name) => name.slice(0, -".txt".length));

function load(name: string): string {
  return readFileSync(resolve(SAMPLES_DIR, `${name}.txt`), "utf8");
}

const runCompoundBody = (command: string, raw: string): string =>
  stripOutputMarkers(applyBashFilterToStdout(raw, false, planBashFilter(command)));

/** The lines of `printed` that `shown` does not have, a run of one line counting for each of them. */
function lost(printed: string, shown: string): string[] {
  const kept = new Set(shown.split("\n").map((line) => line.replace(/ \(×\d+\)$/, "")));
  return stripAnsi(printed).split("\n").filter((line) => !kept.has(line));
}

describe("every line of every capture comes back", () => {
  test("whatever printed it", () => {
    const whole = CAPTURES.map((name) => [name, dropNoise(load(name))] as const).filter(([, printed]) => printed.length <= ONE_CUT_ABOVE_CHARS);
    expect(whole.length).toBeGreaterThan(120);
    for (const [name, printed] of whole) expect(lost(printed, runCompoundBody("./run.sh", printed)), name).toEqual([]);
  });

  test.each([
    ["eslint . && go build ./...", ["eslint-errors", "go-build-error"]],
    ["shellcheck script.sh && mypy src/", ["shellcheck", "mypy-err"]],
    ["yamllint file.yaml && hadolint Dockerfile", ["yamllint", "hadolint"]],
    ["pre-commit run --all-files; git stash list", ["pre-commit", "git-stash"]],
    ["pip install -r requirements.txt; df -h", ["pip-install", "df-h"]],
  ])("of each program in `%s`", (command, captures) => {
    const printed = captures.map(load).join("");
    expect(lost(printed, runCompoundBody(command, printed))).toEqual([]);
  });
});

describe("a long chain is cut, head and tail kept", () => {
  // A row from the middle of the 442-line sample. It is NOT expected to
  // survive, and saying so here is the honest form of the assertion: a
  // head/tail cut that kept it would not be cutting.
  const MIDDLE_ROW = "[kworker/10:2-cgroup_free]";

  test("keeps the header, drops the middle, and says how much", () => {
    const raw = load("ps-aux");
    expect(raw).toContain(MIDDLE_ROW);

    const body = runCompoundBody("ps aux && ls -la", raw);
    expect(body).toContain("USER");
    expect(body).toContain("PID");
    expect(body).toMatch(/lines omitted/);
    expect(body).not.toContain(MIDDLE_ROW);
    // The one cut keeps 40 head and 60 tail lines of the 442 (floor.ts).
    expect(body.split("\n").length).toBeLessThan(raw.split("\n").length / 4);
  });
});

describe("a verdict of the user's filter stands in for its own command's output alone", () => {
  useUserFilters([{ name: "check", matchCommand: "^check\\b", matchOutput: [{ pattern: "all good", message: "check: ok" }] }]);
  const PRINTED = "all good\nbuild artifacts written to dist/\n";

  test("the command by itself", () => {
    expect(planBashFilter("check all").isCompound).toBe(false);
    expect(runCompoundBody("check all", PRINTED)).toBe("check: ok");
  });

  test.each(["cd /tmp && check all", "check all; ls dist"])("not in a chain: %s", (command) => {
    expect(findFilterForCommand(command)?.name).toBe("check");
    expect(planBashFilter(command).isCompound).toBe(true);
    expect(runCompoundBody(command, PRINTED)).toBe(PRINTED);
  });
});

describe("a diff comes back with its hunks, and so does what ran beside it", () => {
  /** What the header of a file's diff says again of its `diff --git` line. */
  const REPEATED_RE = /^(?:index |--- a\/|\+\+\+ b\/)/;
  const lines = (text: string): string[] => text.split("\n").filter((line) => !REPEATED_RE.test(line));

  test.each([
    ["git status --porcelain && git show HEAD", load("git-status-porcelain") + load("git-show-full")],
    ["git status --porcelain && git diff", load("git-status-porcelain") + load("git-diff").repeat(4)],
    ["git diff && echo BUILD-OK", `${load("git-diff").repeat(4)}BUILD-OK\n`],
  ])("%s", (command, raw) => {
    expect(raw.length).toBeGreaterThan(10_000);
    expect(lines(runCompoundBody(command, raw))).toEqual(lines(raw));
  });
});

describe("grep output in an unmatched chain is grouped by file", () => {
  const COMMAND = "grep -rn foo . && ls -la";

  test("hoists the repeated path", () => {
    const raw = load("grep");
    const body = runCompoundBody(COMMAND, raw);

    expect(body.length).toBeLessThan(raw.length);
    // Every match survives; only the repeated prefix is gone.
    expect(body).toContain("1909:        const isAbortError =");
    expect(body).toContain("1919:        if (isAbortError) {");
    expect(body).toContain("export function isAbortError");
  });

  test("declines output that carries no line numbers", () => {
    // `rg` without `-n` prints `path:text`, which has no line number to split
    // on — grouping it would have to guess where the path ends.
    const raw = load("rg-relative");
    expect(runCompoundBody(COMMAND, raw)).toBe(raw);
  });
});

// Losses found by review, each reproduced here against the shipped pipeline
// rather than against the stage in isolation — the stage was innocent in both,
// the fence around it was not.
describe("the floor declines where a stage would corrupt rather than shorten", () => {
  // Before the diagnostics fence this returned ONE line marked `(98 updates)`.
  const DIAGNOSTICS = Array.from(
    { length: 98 },
    (_, i) =>
      `src/f${i}.ts(${i + 1},5): error TS2322: Type 'string' is not assignable to type 'number'.`,
  ).join("\n");

  test("98 diagnostics behind a wrapper script survive whole", () => {
    const body = runCompoundBody("./scripts/check.sh 1", DIAGNOSTICS);

    expect(body.split("\n").filter(l => l.includes("error TS"))).toHaveLength(98);
    expect(body).toContain("src/f97.ts(98,5)");
  });

  test("a page of grep hits is reshaped but never digit-collapsed", () => {
    const raw = Array.from(
      { length: 40 },
      (_, i) => `src/http.ts:${i + 1}:const accept = 1`,
    )
      .concat(["src/other.ts:9:const accept = 2"])
      .join("\n");
    const body = runCompoundBody("grep -rn Accept . && ls -la", raw);

    expect(body).toContain("src/http.ts");
    expect(body).not.toContain("updates)");
    expect(body.split("\n").filter(l => l.includes("const accept"))).toHaveLength(41);
  });
});
