// The Bash output filter findings of the 2026-12-25..31 census, through the
// filter's public entry points. A `census 12-31` test states what the fix must
// produce and is red on main; a `control` holds today and must keep holding.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { applyBashFilterToStdout, overBudgetFileRead, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";

const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR;
const priorOneCut = process.env.CLAUDIN_BASH_ONE_CUT;
let configDir = "";

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), "census1231-filter-"));
  process.env.CLAUDIN_CONFIG_DIR = configDir;
});
beforeEach(() => {
  delete process.env.CLAUDIN_BASH_ONE_CUT;
});
afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR;
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir;
  if (priorOneCut === undefined) delete process.env.CLAUDIN_BASH_ONE_CUT;
  else process.env.CLAUDIN_BASH_ONE_CUT = priorOneCut;
  rmSync(configDir, { recursive: true, force: true });
});

const run = (command: string, raw: string): string =>
  applyBashFilterToStdout(raw, false, planBashFilter(command, { allowRewrite: false }));

/** Exactly `chars` chars in lines of 50, all different, none a path or an error. */
function text(chars: number): string {
  const row = (i: number): string => `${`row ${i.toString(26).replace(/\d/g, (d) => "qrstuvwxyz"[Number(d)]!)} `.padEnd(49, "·")}\n`;
  const rows = Array.from({ length: Math.floor(chars / 50) }, (_, i) => row(i)).join("");
  return rows + (chars > rows.length ? `${"·".repeat(chars - rows.length - 1)}\n` : "");
}

describe("a result is cut by its size, not by its lines", () => {
  const MIXED = "git log --oneline -5; python3 report.py; sed -n 1,80p src/a.ts";

  test("census 12-31: 15,000 chars come back whole, however many lines they are", () => {
    const raw = text(15_000);
    expect(raw).toHaveLength(15_000);
    expect(raw.split("\n").length).toBeGreaterThan(250);
    expect(run(MIXED, raw)).toBe(raw);
  });

  test("census 12-31: a page of diagnostics has the same limit, not one of its own", () => {
    const raw = `${Array.from({ length: 180 }, (_, i) => `src/f${i}.ts(${i},5): error TS2322: Type 'string' is not assignable to type.`).join("\n")}\n`;
    expect(raw.length).toBeGreaterThan(8_000);
    expect(raw.length).toBeLessThan(15_000);
    expect(run("./scripts/check.sh", raw)).toBe(raw);
  });

  test("census 12-31: nor has a chain with a spec in it, which takes the same cut", () => {
    const raw = text(12_000);
    expect(run("du -sh src; python3 report.py", raw)).toBe(raw);
  });

  test("control: one line past the limit, the first 40 and the last 60 stay", () => {
    const raw = text(15_050);
    const out = run(MIXED, raw);
    expect(out).toContain("lines omitted…");
    const rows = raw.split("\n");
    expect(out).toContain(rows[39]!);
    expect(out).not.toContain(rows[40]!);
    expect(out).not.toContain(rows.at(-61)!);
    expect(out).toContain(rows.at(-60)!);
  });

  test("control: an error in the middle of a long one stays, with the lines around it", () => {
    const rows = text(30_000).split("\n");
    rows[300] = "error: expected 634, received 641";
    const out = run(MIXED, rows.join("\n"));
    expect(out).toContain("lines omitted…");
    expect(out).toContain("error: expected 634, received 641");
    expect(out).toContain(rows[296]!);
  });

  test("control: du alone keeps the cut of its own spec", () => {
    const du = `${Array.from({ length: 200 }, (_, i) => `${i + 1}K\tsrc/dir${i}`).join("\n")}\n`;
    expect(run("du -h src", du)).toContain("lines omitted");
  });
});

describe("a read that names its directory in a variable comes back whole", () => {
  // Over the size limit and under the read lane's, so only the lane keeps it.
  const FILE = text(20_000);

  test.each([
    ["cat", "S=/tmp/x; cat $S/a.log"],
    ["quoted, in braces", 'S=/tmp/x; cat "${S}/a.log"'],
    ["head", "S=/tmp/x && head -400 $S/a.log"],
    ["cd into it", "W=/tmp/x; cd $W && cat a.log"],
    ["one built from another", 'S=/tmp/x; W=$S/repo; ls $S; cat "$W/a.log"'],
  ])("census 12-31: %s", (_, command) => {
    expect(run(command, FILE)).toBe(`<bash-output-read>${FILE}</bash-output-read>`);
  });

  test("census 12-31: past the lane's size, its files are known by their paths, for the whole ones that fit to stay", () => {
    const plan = planBashFilter("S=/tmp/x; cat $S/a.log $S/b.log", { allowRewrite: false });
    expect(overBudgetFileRead(text(40_000), plan, false)?.map((word) => word.text)).toEqual(["/tmp/x/a.log", "/tmp/x/b.log"]);
  });

  test("control: the same read by its path, and one with a bound, already do", () => {
    for (const command of ["cat /tmp/x/a.log", "S=/tmp/x; sed -n 1,400p $S/a.log", "S=/tmp/x\ngrep -n row $S/a.log $S/b.log | head -400"]) {
      expect(run(command, FILE)).toBe(`<bash-output-read>${FILE}</bash-output-read>`);
    }
  });

  test.each([
    ["a value the shell works out", "S=$(mktemp -d); cat $S/a.log"],
    ["bound again further on", "S=/tmp/x; echo a; S=/tmp/y; cat $S/a.log"],
    ["a loop over the same name", "S=/tmp/x; for S in a b; do cat $S/a.log | sort; done"],
    ["another program beside the read", "S=/tmp/x; python3 $S/a.py; cat $S/a.log"],
  ])("control: still cut: %s", (_, command) => {
    expect(run(command, FILE)).toContain("lines omitted…");
  });
});

describe("a `| tail` on the last step of a chain is about that step alone", () => {
  // Five times in one session the model looked for DONE this way, and got the percentage.
  test.each([
    ["a search", "grep -E '^DONE' run.log; grep -oE '[0-9]+%' run.log | tail -1"],
    ["a label", "echo '== tests'; bun test | tail -1"],
    ["another program", "bash run.sh && bun test 2>&1 | tail -1"],
    ["one more behind a cd", "cd src; ls; bun test | tail -1"],
  ])("census 12-31: what the steps before it print is kept: %s", (_, command) => {
    const plan = planBashFilter(command);
    expect(plan.effectiveCommand).toBe(command);
    expect(applyBashFilterToStdout("DONE 3 failed\n98%\n", false, plan)).toBe("DONE 3 failed\n98%\n");
  });

  test.each([
    ["nothing", "bun test | tail -1"],
    ["a cd", "cd src && bun test 2>&1 | tail -1"],
    ["an assignment and an export", "S=/tmp/x; export CI=1; bun test $S | tail -1"],
    ["a file it loads", "source .env && bun test | tail -1"],
  ])("control: behind steps that print nothing the filter still takes it over: %s", (_, command) => {
    const plan = planBashFilter(command);
    expect(plan.effectiveCommand).toBe(command.replace(" | tail -1", ""));
    expect(plan.droppedReducer?.lines).toBe(1);
  });
});
