import { describe, expect, test } from "bun:test";
import {
  applyPipeline,
  hasCompound,
  matchesCommand,
  parseBashCommand,
} from "src/tools/shared/outputFilter/Bash/pipeline.js";
import type { FilterSpec } from "src/tools/shared/outputFilter/Bash/types.js";

// ---------------------------------------------------------------------------
// parseBashCommand
// ---------------------------------------------------------------------------

describe("parseBashCommand", () => {
  test("parses simple command", () => {
    const ctx = parseBashCommand("npm install");
    expect(ctx.verb).toBe("npm");
    expect(ctx.command).toBe("npm install");
  });

  test("strips env assignments", () => {
    const ctx = parseBashCommand("FOO=bar BAZ=qux node server.js");
    expect(ctx.verb).toBe("node");
    expect(ctx.command).toBe("node server.js");
  });

  test("strips sudo prefix", () => {
    const ctx = parseBashCommand("sudo apt update");
    expect(ctx.verb).toBe("apt");
    expect(ctx.command).toBe("apt update");
  });

  test("strips time prefix", () => {
    const ctx = parseBashCommand("time make build");
    expect(ctx.verb).toBe("make");
    expect(ctx.command).toBe("make build");
  });

  test("strips runner prefixes (npx, poetry run, pnpm dlx, …)", () => {
    expect(parseBashCommand("npx eslint .").verb).toBe("eslint");
    expect(parseBashCommand("npx -y prettier --check .").verb).toBe("prettier");
    expect(parseBashCommand("bunx vitest run").verb).toBe("vitest");
    expect(parseBashCommand("poetry run pytest -x").verb).toBe("pytest");
    expect(parseBashCommand("uv run ruff check .").verb).toBe("ruff");
    expect(parseBashCommand("pnpm dlx prettier .").verb).toBe("prettier");
    expect(parseBashCommand("yarn dlx prettier .").verb).toBe("prettier");
  });

  test("strips env + wrapper + runner in any interleaving", () => {
    const ctx = parseBashCommand("sudo CI=1 npx eslint src/");
    expect(ctx.verb).toBe("eslint");
    expect(ctx.command).toBe("eslint src/");
  });

  test("does not strip script-by-name runners", () => {
    expect(parseBashCommand("npm run lint").verb).toBe("npm");
    expect(parseBashCommand("bun run dev").verb).toBe("bun");
  });

  test("runner with unknown flag stops the strip (fail-open)", () => {
    expect(parseBashCommand("uv run --with rich pytest").verb).toBe("--with");
  });
});

// ---------------------------------------------------------------------------
// hasCompound
// ---------------------------------------------------------------------------

describe("hasCompound", () => {
  test("returns false for simple command", () => {
    expect(hasCompound("npm install")).toBe(false);
  });

  test("returns true for &&", () => {
    expect(hasCompound("npm install && npm test")).toBe(true);
  });

  test("returns true for ||", () => {
    expect(hasCompound("npm install || echo fail")).toBe(true);
  });

  test("returns true for $(...)", () => {
    expect(hasCompound("echo $(date)")).toBe(true);
  });

  test("returns true for backticks", () => {
    expect(hasCompound("echo `date`")).toBe(true);
  });

  test("returns true for if/then", () => {
    expect(hasCompound("if [ -f foo ]; then echo ok; fi")).toBe(true);
  });

  test("returns true for single pipe |", () => {
    expect(hasCompound("git log | head -10")).toBe(true);
  });

  test("returns true for single semicolon ;", () => {
    expect(hasCompound("git log; ls")).toBe(true);
  });

  test("returns false for --for-each-ref (P1: for inside flag name)", () => {
    expect(hasCompound("git log --for-each-ref")).toBe(false);
  });

  test("returns false for 'echo task done' (P2: done as argument word)", () => {
    expect(hasCompound('echo "task done"')).toBe(false);
  });

  // Redirection forms that contain `&` but are not command separators.
  // Without these branches in splitTopLevelSegments, the filter was skipping
  // every `bun run build 2>&1` invocation observed in the A/B bench.
  test("returns false for 2>&1 (fd dup)", () => {
    expect(hasCompound("bun run build 2>&1")).toBe(false);
  });

  test("returns false for >&2 (stdout to stderr)", () => {
    expect(hasCompound("echo error >&2")).toBe(false);
  });

  test("returns false for &> (bash stdout+stderr to file)", () => {
    expect(hasCompound("cmd &> /tmp/log")).toBe(false);
  });

  test("returns false for &>> (bash append both)", () => {
    expect(hasCompound("cmd &>> /tmp/log")).toBe(false);
  });

  test("still returns true for backgrounded command (cmd &)", () => {
    expect(hasCompound("long-running &")).toBe(true);
  });

  test("still returns true for cmd1 & cmd2 (background separator)", () => {
    expect(hasCompound("cmd1 & cmd2")).toBe(true);
  });

  test("still returns true for |& (bash pipe with stderr)", () => {
    expect(hasCompound("cmd1 |& cmd2")).toBe(true);
  });

  test("returns true when redirection is combined with && (compound wins)", () => {
    expect(hasCompound("bun run build 2>&1 && echo ok")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// splitTopLevelSegments
// ---------------------------------------------------------------------------

import {
  splitTopLevelSegments,
} from "src/tools/shared/outputFilter/Bash/pipeline.js";

describe("splitTopLevelSegments", () => {
  test("splits on &&", () => {
    expect(splitTopLevelSegments("cd src && ls -la")).toEqual([
      "cd src",
      "ls -la",
    ]);
  });

  test("splits on ;", () => {
    expect(splitTopLevelSegments("pwd; ls")).toEqual(["pwd", "ls"]);
  });

  test("splits on ||", () => {
    expect(splitTopLevelSegments("npm test || echo failed")).toEqual([
      "npm test",
      "echo failed",
    ]);
  });

  test("splits a three-segment chain", () => {
    expect(splitTopLevelSegments("cd a && pwd && ls")).toEqual([
      "cd a",
      "pwd",
      "ls",
    ]);
  });

  test("respects double quotes around ;", () => {
    expect(splitTopLevelSegments('echo "a; b" && ls')).toEqual([
      'echo "a; b"',
      "ls",
    ]);
  });

  test("respects single quotes around &&", () => {
    expect(splitTopLevelSegments("echo 'x && y'; pwd")).toEqual([
      "echo 'x && y'",
      "pwd",
    ]);
  });

  test("respects escaped quote inside double quotes", () => {
    expect(splitTopLevelSegments('echo "a\\";b" && pwd')).toEqual([
      'echo "a\\";b"',
      "pwd",
    ]);
  });

  test("returns null for single pipe", () => {
    expect(splitTopLevelSegments("git log | head")).toBeNull();
  });

  test("returns null for background &", () => {
    expect(splitTopLevelSegments("pwd & ls")).toBeNull();
  });

  test("returns null for $(...) subshell", () => {
    expect(splitTopLevelSegments("echo $(date) && ls")).toBeNull();
  });

  test("returns null for backtick subshell", () => {
    expect(splitTopLevelSegments("echo `date` && ls")).toBeNull();
  });

  test("returns null for process substitution", () => {
    expect(splitTopLevelSegments("diff <(ls a) <(ls b)")).toBeNull();
  });

  test("returns null for control-flow keyword", () => {
    expect(splitTopLevelSegments("if [ -f x ]; then ls; fi")).toBeNull();
  });

  test("returns null for unclosed quote", () => {
    expect(splitTopLevelSegments('echo "unterminated && ls')).toBeNull();
  });

  test("drops empty segments", () => {
    expect(splitTopLevelSegments("ls;; pwd")).toEqual(["ls", "pwd"]);
  });
});

// ---------------------------------------------------------------------------
// splitTrailingReducerPipe
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// splitTrailingReducerPipe — the chain in front of the reducer
//
// `|` binds tighter than `&&`/`||`/`;`, so `a && b | tail -5` is `a && (b | tail -5)`
// and running `a && b` in its place is the same execution. Until these branches
// existed the whole shape was refused, and that cost the registry every
// `cd X && CMD | tail -N`: the atomic form resolved to CMD's spec, the same
// command behind a `cd` resolved to nothing. `compoundRouting.test.ts` pins the
// routing consequence for all 104 specs; this block pins the scanner.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// matchesCommand
// ---------------------------------------------------------------------------

describe("matchesCommand", () => {
  const filter: FilterSpec = {
    name: "npm",
    matchCommand: /^npm$/,
  };

  test("matches simple command", () => {
    expect(matchesCommand(filter, "npm install")).toBe(true);
  });

  test("rejects compound command", () => {
    expect(matchesCommand(filter, "npm install && npm test")).toBe(false);
  });

  test("rejects non-matching command", () => {
    expect(matchesCommand(filter, "yarn install")).toBe(false);
  });

  test("respects matchCommandReject", () => {
    const filterWithReject: FilterSpec = {
      name: "npm",
      matchCommand: /^npm$/,
      matchCommandReject: /npm\s+run/,
    };
    expect(matchesCommand(filterWithReject, "npm install")).toBe(true);
    expect(matchesCommand(filterWithReject, "npm run build")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// maybeRewrite
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// applyPipeline — individual stages
// ---------------------------------------------------------------------------

describe("applyPipeline", () => {
  test("stripAnsi removes escape sequences", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      stripAnsi: true,
    };
    const result = applyPipeline(filter, "\x1b[32mHello\x1b[0m World");
    expect(result.body).toBe("Hello World");
    expect(result.applied).toContain("stripAnsi");
  });

  test("replace applies replacement rules", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      replace: [{ pattern: /foo/g, replacement: "bar" }],
    };
    const result = applyPipeline(filter, "foo baz foo");
    expect(result.body).toBe("bar baz bar");
  });

  test("collapseRuns collapses identical lines", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      collapseRuns: true,
    };
    const input = ["line1", "line2", "line2", "line2", "line3"].join("\n");
    const result = applyPipeline(filter, input);
    expect(result.applied).toContain("collapseRuns");
    expect(result.body).toContain("line2");
  });

  test("collapseDigitTemplates collapses digit-varying lines", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      collapseDigitTemplates: true,
    };
    const input = [
      "file 1",
      "file 2",
      "file 3",
      "file 4",
      "file 5",
      "file 6",
    ].join("\n");
    const result = applyPipeline(filter, input);
    expect(result.applied).toContain("collapseDigitTemplates");
  });

  test("collapseDigitTemplates with custom minRun", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      collapseDigitTemplates: { minRun: 3 },
    };
    const input = ["file 1", "file 2", "file 3", "file 4"].join("\n");
    const result = applyPipeline(filter, input);
    expect(result.applied).toContain("collapseDigitTemplates");
  });

  test("dedupGlobal removes duplicate lines", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      dedupGlobal: true,
    };
    const input = ["alpha", "beta", "alpha", "gamma", "beta"].join("\n");
    const result = applyPipeline(filter, input);
    expect(result.applied).toContain("dedupGlobal");
    const lines = result.body.split("\n");
    expect(lines).toEqual(["alpha", "beta", "gamma"]);
  });

  test("matchOutput short-circuits", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      matchOutput: [{ pattern: /ERROR/, message: "Build failed" }],
    };
    const result = applyPipeline(
      filter,
      "some output\nERROR: something broke\nmore output",
    );
    expect(result.shortCircuited).toBe(true);
    expect(result.body).toBe("Build failed");
  });

  test("matchOutput respects unless", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      matchOutput: [
        { pattern: /ERROR/, message: "Build failed", unless: /WARNING/ },
      ],
    };
    const result = applyPipeline(
      filter,
      "WARNING: something\nERROR: something broke",
    );
    expect(result.shortCircuited).toBe(false);
  });

  test("stripLinesMatching removes matching lines", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      stripLinesMatching: [/^\s*$/],
    };
    const result = applyPipeline(filter, "line1\n\nline2\n\nline3");
    expect(result.applied).toContain("stripLinesMatching");
    expect(result.body).toBe("line1\nline2\nline3");
  });

  test("keepLinesMatching keeps only matching lines", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      keepLinesMatching: [/^ERR/],
    };
    const result = applyPipeline(filter, "line1\nERR: bad\nline3\nERR: worse");
    expect(result.applied).toContain("keepLinesMatching");
    expect(result.body).toBe("ERR: bad\nERR: worse");
  });

  test("truncateLineAt truncates long lines", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      truncateLineAt: 10,
    };
    const result = applyPipeline(
      filter,
      "short\nthis is a very long line that exceeds the limit",
    );
    expect(result.applied).toContain("truncateLineAt");
    const lines = result.body.split("\n");
    expect(lines[0]).toBe("short");
    expect(lines[1]?.length ?? 0).toBeLessThanOrEqual(11);
  });

  test("headLines + tailLines keeps bookends", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      headLines: 2,
      tailLines: 1,
    };
    const lines = Array.from({ length: 20 }, (_, i) => `line${i}`);
    const result = applyPipeline(filter, lines.join("\n"));
    expect(result.applied).toContain("headTailLines");
    expect(result.body).toContain("line0");
    expect(result.body).toContain("line19");
  });

  test("maxLines truncates long output", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      maxLines: 5,
      headLines: 2,
      tailLines: 2,
    };
    const lines = Array.from({ length: 100 }, (_, i) => `line${i}`);
    const result = applyPipeline(filter, lines.join("\n"));
    expect(result.applied).toContain("maxLines");
    expect(result.body).toContain("line0");
    expect(result.body).toContain("line99");
  });

  // Census 12-01 (F5): a cut removing a handful of lines traded the whole
  // result for a notice. The fewest it may remove is a tenth of what it keeps.
  describe("the minimum cut", () => {
    const spec = (keepLines?: FilterSpec["keepLines"]): FilterSpec => ({
      name: "test",
      matchCommand: /^test$/,
      maxLines: 100,
      headLines: 40,
      tailLines: 60,
      ...(keepLines ? { keepLines } : {}),
    });
    const body = (n: number) => Array.from({ length: n }, (_, i) => `row ${i}`).join("\n");

    test("109 lines over a 40+60 cut are left whole", () => {
      const result = applyPipeline(spec(), body(109));
      expect(result.body).toBe(body(109));
      expect(result.applied).not.toContain("maxLines");
    });

    test("110 lines are cut by the ten in the middle", () => {
      const result = applyPipeline(spec(), body(110));
      expect(result.body).toContain("…10 lines omitted…");
      expect(result.applied).toContain("maxLines");
    });

    test("30+30 takes a cut of six, not five", () => {
      const du: FilterSpec = { name: "test", matchCommand: /^test$/, maxLines: 60, headLines: 30, tailLines: 30 };
      expect(applyPipeline(du, body(65)).body).toBe(body(65));
      expect(applyPipeline(du, body(66)).body).toContain("…6 lines omitted…");
    });

    test("the spared cut answers to the same minimum", () => {
      // 150 lines, every middle line but nine spared: nine lines to cut, too few.
      const keep = { test: (line: string) => !/^row (4[0-8])$/.test(line), max: 200 };
      const result = applyPipeline(spec(keep), body(150));
      expect(result.body).toBe(body(150));
      const keepFewer = { test: (line: string) => !/^row (4\d)$/.test(line), max: 200 };
      expect(applyPipeline(spec(keepFewer), body(150)).body).toContain("…10 lines omitted…");
    });
  });

  describe("keepLines", () => {
    const spec = (max: number): FilterSpec => ({
      name: "test",
      matchCommand: /^test$/,
      maxLines: 5,
      headLines: 1,
      tailLines: 1,
      keepLines: { test: (line) => line.startsWith("keep"), max },
    });

    test("spares its lines in place and marks each cut run", () => {
      const input = ["h", "a", "b", "keep1", "c", "d", "e", "keep2", "f", "t"].join("\n");
      const result = applyPipeline(spec(10), input);
      expect(result.body).toBe(
        ["h", "…2 lines omitted…", "keep1", "…3 lines omitted…", "keep2", "f", "t"].join("\n"),
      );
      expect(result.applied).toEqual(expect.arrayContaining(["maxLines", "keepLines"]));
    });

    test("past its max, the plain cut", () => {
      const input = ["h", "keep1", "keep2", "keep3", "x", "y", "t"].join("\n");
      const result = applyPipeline(spec(2), input);
      expect(result.body).toBe(["h", "…5 lines omitted…", "t"].join("\n"));
      expect(result.applied).not.toContain("keepLines");
    });

    test("sparing nothing, the plain cut", () => {
      const input = ["h", "a", "b", "c", "d", "e", "t"].join("\n");
      expect(applyPipeline(spec(10), input).body).toBe(["h", "…5 lines omitted…", "t"].join("\n"));
    });

    test("sparing everything cuts nothing and records no cut", () => {
      const input = ["h", "keep1", "keep2", "keep3", "keep4", "keep5", "t"].join("\n");
      const result = applyPipeline(spec(10), input);
      expect(result.body).toBe(input);
      expect(result.applied).not.toContain("maxLines");
    });
  });

  test("onEmpty substitutes empty result", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      stripLinesMatching: [/.*/],
      onEmpty: "(no output)",
    };
    const result = applyPipeline(filter, "anything");
    expect(result.body).toBe("(no output)");
    expect(result.applied).toContain("onEmpty");
  });

  test("P5: maxLines with headLines+tailLines >= lines.length does not expand output", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      maxLines: 10,
      headLines: 20,
      tailLines: 20,
    };
    const input = Array.from({ length: 15 }, (_, i) => `line${i}`).join("\n");
    const result = applyPipeline(filter, input);
    const resultLines = result.body.split("\n");
    expect(resultLines.length).toBeLessThanOrEqual(input.split("\n").length + 1);
  });

  test("empty input returns empty with no reduction", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      stripAnsi: true,
    };
    const result = applyPipeline(filter, "");
    expect(result.body).toBe("");
    expect(result.reductionPct).toBe(0);
  });

  test("reductionPct is computed correctly", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      stripLinesMatching: [/line/],
    };
    const result = applyPipeline(filter, "line1\nline2\nline3");
    expect(result.reductionPct).toBeGreaterThan(0);
  });

  test("locale degrade: matchCommand miss returns no marker, no exception", () => {
    // Simulates non-EN locale where command output regex doesn't match.
    // matchOutput pattern doesn't fire → pipeline runs cleanly, no short-circuit.
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      matchOutput: [{ pattern: /ENGLISH-ONLY/, message: "Build failed" }],
    };
    const result = applyPipeline(filter, "FALLOU: idioma diferente\nlinha 2");
    expect(result.shortCircuited).toBe(false);
    expect(result.body).toBe("FALLOU: idioma diferente\nlinha 2");
  });

  // B-1: stripAnsi must run before matchOutput so ANSI-colorized sentinels match
  test("matchOutput fires on ANSI-colorized output when stripAnsi:true", () => {
    const ansiGreen = "\x1b[32m";
    const ansiReset = "\x1b[0m";
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^cargo$/,
      stripAnsi: true,
      matchOutput: [
        { pattern: /Finished.*release/, message: "Build succeeded" },
      ],
    };
    // Output contains ANSI codes around the sentinel text
    const raw = `${ansiGreen}Finished release [optimized] target(s)${ansiReset}`;
    const result = applyPipeline(filter, raw);
    expect(result.shortCircuited).toBe(true);
    expect(result.body).toBe("Build succeeded");
    expect(result.applied).toContain("stripAnsi");
  });

  test("matchOutput does NOT fire on ANSI-colorized output when pattern anchored and stripAnsi:false", () => {
    const ansiGreen = "\x1b[32m";
    const ansiReset = "\x1b[0m";
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^cargo$/,
      // stripAnsi intentionally omitted
      // Anchored pattern: only matches clean text, not ANSI-wrapped text
      matchOutput: [{ pattern: /^Finished release/, message: "Build succeeded" }],
    };
    // "\x1b[32m" prefix prevents "^Finished" from matching at the start of the string
    const raw = `${ansiGreen}Finished release [optimized] target(s)${ansiReset}`;
    const result = applyPipeline(filter, raw);
    expect(result.shortCircuited).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Rewrite gating + compound short-circuit safety
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Trailing reducer pipe (`| tail -N` / `| cat`) per filter family.
//
// `tail`/`cat` consume all stdin, so `BASE | tail -N` runs BASE identically —
// the trailing reducer should be stripped and the BASE filter applied. We assert
// this holds for ~3 representative commands of every filter family, across the
// tail/`tail -n N`/cat reducer variants. `head` is NOT stripped (SIGPIPE).
// ---------------------------------------------------------------------------
