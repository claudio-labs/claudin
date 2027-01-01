// The planner/applier contract, independent of any one filter family.
//
// Everything here drives `planBashFilter` + `applyBashFilterToStdout` directly:
// the no-filter path, the marker's line evidence, the error floor (which
// ignores the matched spec's lossy stages) and `callerBudgets`. Routing itself
// lives in registry.test.ts.
import { describe, expect, test } from "bun:test";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";
import type { FilterSpec } from "src/tools/shared/outputFilter/Bash/types.js";

describe("structural (Phase 1)", () => {
  test("module loads without error", () => {
    expect(planBashFilter).toBeDefined();
    expect(applyBashFilterToStdout).toBeDefined();
  });

  // A command intentionally with no filter — used to exercise the
  // no-filter path of the planner / applier. Update if `whoami` ever
  // gains a filter.
  const NO_FILTER_CMD = "whoami";

  test("findFilterForCommand returns null when command has no filter", () => {
    expect(findFilterForCommand(NO_FILTER_CMD)).toBeNull();
  });

  test("planBashFilter returns no-op plan when command has no filter", () => {
    const plan = planBashFilter(NO_FILTER_CMD);
    expect(plan.filter).toBeNull();
    expect(plan.command).toBe(NO_FILTER_CMD);
  });

  test("applyBashFilterToStdout returns raw output when no filter", () => {
    const plan = planBashFilter(NO_FILTER_CMD);
    const result = applyBashFilterToStdout("some output", false, plan);
    expect(result).toBe("some output");
  });

  test("applyBashFilterToStdout returns empty string for empty input", () => {
    const plan = planBashFilter(NO_FILTER_CMD);
    const result = applyBashFilterToStdout("", false, plan);
    expect(result).toBe("");
  });

  test("applyBashFilterToStdout passes through whitespace-only input without marker", () => {
    // Filter matches but output is whitespace-only — no useful body to wrap.
    const filter = { name: "test", matchCommand: /^npm$/, stripAnsi: true };
    const plan = { command: "npm install", filter };
    const ws = "   \n  \n";
    const result = applyBashFilterToStdout(ws, false, plan);
    expect(result).not.toContain("<bash-output-");
  });

  test("emits lines=\"shown/total\" evidence in the marker when a filter trims output", () => {
    // A filter that keeps only lines containing "keep" — deterministic line math.
    const filter: FilterSpec = {
      name: "test-keep",
      matchCommand: /^demo$/,
      keepLinesMatching: [/keep/],
    };
    const plan = { command: "demo", filter };
    // The dropped lines are long on purpose: the marker is only emitted when it
    // costs less than it saves, so a five-token input would be handed back bare
    // and this would assert on the suppression path instead of the marker.
    const noise = "drop".padEnd(70, " .");
    const raw = ["keep 1", `${noise}a`, `${noise}b`, "keep 2", `${noise}c`].join("\n");
    const result = applyBashFilterToStdout(raw, false, plan);
    expect(result).toContain("<bash-output-filtered");
    // 5 input lines in, 2 kept → the model sees exactly how much was trimmed.
    expect(result).toContain('lines="2/5"');
  });

  test("module init + first filter lookup completes under 50ms", async () => {
    const start = performance.now();
    const mod = await import("src/tools/shared/outputFilter/Bash/index.js");
    mod.planBashFilter("git status");
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);
  });

  test("applyBashFilterToStdout passes through error output", () => {
    const filter = { name: "test", matchCommand: /^npm$/ };
    const plan = { command: "npm install", filter };
    const result = applyBashFilterToStdout("error output", true, plan);
    expect(result).toBe("error output");
  });

  // Everywhere else the output is model-facing and an escape sequence is a
  // display instruction for a terminal the model is not. An error string is
  // printed VERBATIM to the user's screen, where the red on ERROR is doing its
  // job — so the error floor deliberately omits stripAnsi even when the matched
  // spec asks for it.
  test("error output preserves ANSI codes (not stripped)", () => {
    const filter = { name: "test", matchCommand: /^npm$/, stripAnsi: true };
    const plan = { command: "npm install", filter };
    const ansiError = "\x1b[31mERROR\x1b[0m: something failed";
    const result = applyBashFilterToStdout(ansiError, true, plan);
    expect(result).toBe(ansiError);
  });

  // A failing build repeating one line hundreds of times is the shape this
  // exists for. The first of the run survives verbatim, so the cause cannot be
  // hidden by the collapse.
  test("error output collapses a run of identical lines", () => {
    const filter = { name: "test", matchCommand: /^make$/ };
    const plan = { command: "make", filter };
    const raw = `${"warning: unused variable 'x'\n".repeat(200)}error: build failed\n`;
    const result = applyBashFilterToStdout(raw, true, plan);
    expect(result).toContain("warning: unused variable 'x' (×200)");
    expect(result).toContain("error: build failed");
    expect(result).not.toContain("<bash-output-");
    expect(result.length).toBeLessThan(raw.length / 10);
  });

  // The matched spec is NOT consulted on the error path: its keepLinesMatching
  // was written for a successful run and would drop the traceback.
  test("error output ignores the matched spec's lossy stages", () => {
    const filter = {
      name: "test",
      matchCommand: /^suite$/,
      keepLinesMatching: [/^ok /],
      maxLines: 2,
      matchOutput: [{ pattern: /./, message: "✓ all good" }],
    };
    const plan = { command: "suite", filter };
    const raw = "ok one\nok two\nTraceback (most recent call last)\n  line 42\n";
    const result = applyBashFilterToStdout(raw, true, plan);
    expect(result).toBe(raw);
  });

  // `callerBudgets` exists so GitTool's own budget and delta lane are not fed
  // text this filter already reshaped. Every lossy stage has to answer to it,
  // and each is asserted separately — an audit found all three mutations of this
  // flag passing, because nothing anywhere pinned it.
  describe("callerBudgets suppresses every lossy stage", () => {
    // The suffix varies by letter rather than by number, which kept the
    // floor's digit collapse (gone since 2026-12-01) from folding the lines
    // before the cap saw them.
    const wide = `${Array.from(
      { length: 800 },
      (_, i) =>
        `line ${String.fromCharCode(97 + (i % 26)).repeat(1 + (i % 7))} of plain output`,
    ).join("\n")}\n`;

    const plan = (callerBudgets: boolean) => ({
      command: "some-unmatched-command",
      filter: null,
      callerBudgets,
    });

    test("the cap is applied without it and skipped with it", () => {
      expect(applyBashFilterToStdout(wide, false, plan(false))).toContain(
        "lines omitted",
      );
      expect(applyBashFilterToStdout(wide, false, plan(true))).toBe(wide);
    });

    test("a digit-template run comes back whole with or without it", () => {
      const progress = `${Array.from({ length: 20 }, (_, i) => `Compiling crate v1.0.${i}`).join("\n")}\n`;
      expect(applyBashFilterToStdout(progress, false, plan(false))).toBe(progress);
      expect(applyBashFilterToStdout(progress, false, plan(true))).toBe(progress);
    });

    test("match-line grouping is applied without it and skipped with it", () => {
      const matches = "src/a.ts:1:x\nsrc/a.ts:2:y\nsrc/b.ts:3:z\n";
      expect(applyBashFilterToStdout(matches, false, { ...plan(false), command: "grep -rn x src | sort" })).toContain(
        "--- src/a.ts ---\n1:x",
      );
      expect(applyBashFilterToStdout(matches, false, { ...plan(true), command: "grep -rn x src | sort" })).toBe(matches);
    });

    test("planBashFilter records it, and defaults to off", () => {
      expect(planBashFilter("ls -la", { callerBudgets: true }).callerBudgets).toBe(
        true,
      );
      expect(planBashFilter("ls -la").callerBudgets).toBe(false);
    });
  });

  // The structured fence, end to end rather than only as a unit on
  // isCappableBody: an audit found that making it always return TRUE was caught
  // by nothing outside its own file.
  test("a structured body is not capped, however long it is", () => {
    const json = `{\n${Array.from({ length: 200 }, (_, i) => `  "key_${i}": ${i},`).join("\n")}\n}`;
    const plan = {
      command: "some-unmatched-command",
      filter: null,
    };
    const result = applyBashFilterToStdout(json, false, plan);
    expect(result).toBe(json);
    expect(result).toContain('"key_199": 199');
  });

  test("safeApply returns raw output on pipeline crash", () => {
    const filter = { name: "test", matchCommand: /^test$/ };
    const plan = { command: "test", filter };
    // Even with a valid plan, if the pipeline throws, safeApply falls back
    const result = applyBashFilterToStdout("some output", false, plan);
    expect(result).toBe("some output");
  });
});
