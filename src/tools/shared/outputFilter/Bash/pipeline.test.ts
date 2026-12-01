import { describe, expect, test } from "bun:test";
import {
  exitCodeAfterRewrite,
  planBashFilter,
} from "src/tools/shared/outputFilter/Bash/index.js";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";
import {
  applyPipeline,
  hasCompound,
  matchesCommand,
  maybeRewrite,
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
    expect(ctx.args).toEqual(["install"]);
  });

  test("strips env assignments", () => {
    const ctx = parseBashCommand("FOO=bar BAZ=qux node server.js");
    expect(ctx.verb).toBe("node");
    expect(ctx.args).toEqual(["server.js"]);
  });

  test("strips sudo prefix", () => {
    const ctx = parseBashCommand("sudo apt update");
    expect(ctx.verb).toBe("apt");
    expect(ctx.args).toEqual(["update"]);
  });

  test("strips time prefix", () => {
    const ctx = parseBashCommand("time make build");
    expect(ctx.verb).toBe("make");
    expect(ctx.args).toEqual(["build"]);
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
    expect(ctx.args).toEqual(["src/"]);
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
  splitTrailingReducerPipe,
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

describe("splitTrailingReducerPipe", () => {
  test("strips `| tail -N`", () => {
    expect(splitTrailingReducerPipe("bun test src/x | tail -40")).toEqual({
      base: "bun test src/x",
      reducer: { text: "tail -40", lines: 40 },
    });
  });

  test("strips `| tail -n N`", () => {
    expect(splitTrailingReducerPipe("git log | tail -n 5")).toEqual({
      base: "git log",
      reducer: { text: "tail -n 5", lines: 5 },
    });
  });

  test("strips `| tail -1` (any count)", () => {
    expect(splitTrailingReducerPipe("git log --oneline | tail -1")).toEqual({
      base: "git log --oneline",
      reducer: { text: "tail -1", lines: 1 },
    });
  });

  test("strips `| cat` (bare)", () => {
    expect(splitTrailingReducerPipe("ls -R src | cat")).toEqual({
      base: "ls -R src",
      // `cat` caps nothing, so there is no line count to make good on later.
      reducer: { text: "cat", lines: null },
    });
  });

  test("keeps redirection in the base (2>&1)", () => {
    expect(splitTrailingReducerPipe("git diff 2>&1 | tail -50")).toEqual({
      base: "git diff 2>&1",
      reducer: { text: "tail -50", lines: 50 },
    });
  });

  test("returns null for `| head` (SIGPIPE early-exit)", () => {
    expect(splitTrailingReducerPipe("ls -R src | head -200")).toBeNull();
  });

  test("returns null for `tail -f`", () => {
    expect(splitTrailingReducerPipe("cmd | tail -f")).toBeNull();
  });

  test("returns null for `cat` with args", () => {
    expect(splitTrailingReducerPipe("cmd | cat -A")).toBeNull();
    expect(splitTrailingReducerPipe("cmd | cat file")).toBeNull();
  });

  test("returns null when a non-reducer sits between (sort)", () => {
    expect(
      splitTrailingReducerPipe("git diff --stat | sort -rn | tail"),
    ).toBeNull();
  });

  test("returns null for two top-level pipes to a reducer", () => {
    expect(splitTrailingReducerPipe("a | b | tail -5")).toBeNull();
  });

  test("returns null for a bare atomic command (no pipe)", () => {
    expect(splitTrailingReducerPipe("git log")).toBeNull();
  });

  test("returns null for subshell / background / heredoc", () => {
    expect(splitTrailingReducerPipe("echo $(date) | tail -5")).toBeNull();
    expect(splitTrailingReducerPipe("cmd & | tail -5")).toBeNull();
  });

  test("respects quotes around the pipe", () => {
    expect(splitTrailingReducerPipe("echo 'a | tail' | tail -5")).toEqual({
      base: "echo 'a | tail'",
      reducer: { text: "tail -5", lines: 5 },
    });
  });

  test("reads the line cap the caller has to make good on", () => {
    // Bare `tail` keeps 10; `-c` counts bytes, which we do not reproduce.
    expect(splitTrailingReducerPipe("git log | tail")?.reducer).toEqual({
      text: "tail",
      lines: 10,
    });
    expect(splitTrailingReducerPipe("git log | tail -c 200")?.reducer).toEqual({
      text: "tail -c 200",
      lines: null,
    });
  });
});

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

describe("splitTrailingReducerPipe — chained base", () => {
  test("strips the reducer off the last command of an && chain", () => {
    expect(
      splitTrailingReducerPipe("cd /repo && bun test src/x 2>&1 | tail -30"),
    ).toEqual({
      base: "cd /repo && bun test src/x 2>&1",
      reducer: { text: "tail -30", lines: 30 },
    });
  });

  test("works for ; and || chains too", () => {
    expect(splitTrailingReducerPipe("cd /repo; make lint | cat")).toEqual({
      base: "cd /repo; make lint",
      reducer: { text: "cat", lines: null },
    });
    expect(splitTrailingReducerPipe("a || b | tail -5")).toEqual({
      base: "a || b",
      reducer: { text: "tail -5", lines: 5 },
    });
  });

  test("keeps a three-segment prefix intact", () => {
    expect(
      splitTrailingReducerPipe("cd /repo && source .env && make lint | tail -20"),
    ).toEqual({
      base: "cd /repo && source .env && make lint",
      reducer: { text: "tail -20", lines: 20 },
    });
  });

  // Named for what it pins, not for the guard it looks like it pins. The
  // `pipeIndex >= 0` test in the separator branches is defence in depth and
  // this passes with it deleted: the first case is caught by the second-pipe
  // check, and the second by `isPureReducer`, since `reducer` is sliced to the
  // end of the string and `tail -4 && b` is not a pure reducer.
  test("a pipe that is not the chain's trailing one never yields a base", () => {
    expect(splitTrailingReducerPipe("a | tail -4 && b | tail -3")).toBeNull();
    expect(splitTrailingReducerPipe("a | tail -4 && b")).toBeNull();
    expect(splitTrailingReducerPipe("a | cat; b")).toBeNull();
  });

  test("refuses a second pipe inside the last command", () => {
    expect(splitTrailingReducerPipe("cd /repo && a | b | tail -5")).toBeNull();
  });

  test("refuses a non-reducer sink even behind a chain", () => {
    expect(splitTrailingReducerPipe("cd /repo && ls -R | head -50")).toBeNull();
    expect(splitTrailingReducerPipe("cd /repo && ls -R | grep foo")).toBeNull();
  });

  test("a separator inside quotes does not start a new command", () => {
    expect(splitTrailingReducerPipe("echo 'a && b' | tail -5")).toEqual({
      base: "echo 'a && b'",
      reducer: { text: "tail -5", lines: 5 },
    });
  });

  test("still refuses background, subshell and heredoc in the prefix", () => {
    expect(splitTrailingReducerPipe("a & b | tail -5")).toBeNull();
    expect(splitTrailingReducerPipe("cd $(pwd) && ls | tail -5")).toBeNull();
    expect(splitTrailingReducerPipe("cd /repo && echo `date` | tail -5")).toBeNull();
  });

  // The base is EXECUTED, so it has to be the string the user wrote. Rebuilding
  // it from the scanner's buffer dropped the backslash of an escaped character,
  // and `echo a&b` is not `echo a\&b` — bash backgrounds `echo a` and runs `b`.
  test("the base is sliced from the original, not rebuilt from the scan buffer", () => {
    expect(splitTrailingReducerPipe("echo a\\&b | tail -5")?.base).toBe(
      "echo a\\&b",
    );
    expect(splitTrailingReducerPipe('echo "a\\"b" | tail -5')?.base).toBe(
      'echo "a\\"b"',
    );
  });
});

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

describe("maybeRewrite", () => {
  test("returns null when no rewriteCommand", () => {
    const filter: FilterSpec = { name: "test", matchCommand: /^test$/ };
    expect(maybeRewrite(filter, "test foo")).toBeNull();
  });

  test("returns null when rewrite returns same command", () => {
    const filter: FilterSpec = {
      name: "test",
      matchCommand: /^test$/,
      rewriteCommand: () => "test foo",
    };
    expect(maybeRewrite(filter, "test foo")).toBeNull();
  });

  test("returns rewrite result when different", () => {
    const filter: FilterSpec = {
      name: "docker",
      matchCommand: /^docker$/,
      rewriteCommand: (ctx) =>
        ctx.args[0] === "build" ? `${ctx.command} --progress=plain` : null,
    };
    const result = maybeRewrite(filter, "docker build .");
    expect(result).toEqual({
      rewritten: "docker build . --progress=plain",
      original: "docker build .",
    });
  });

  test("returns null when rewriteCommand returns null", () => {
    const filter: FilterSpec = {
      name: "docker",
      matchCommand: /^docker$/,
      rewriteCommand: (ctx) =>
        ctx.args[0] === "build" ? `${ctx.command} --progress=plain` : null,
    };
    expect(maybeRewrite(filter, "docker run .")).toBeNull();
  });

  test("re-prepends runner prefix onto the rewritten command", () => {
    // The rewritten command is executed — dropping the runner would change
    // which binary runs (`fake` from PATH instead of via npx).
    const filter: FilterSpec = {
      name: "fake",
      matchCommand: /^fake\b/,
      rewriteCommand: (ctx) => `${ctx.command} --quiet`,
    };
    const result = maybeRewrite(filter, "npx -y fake build");
    expect(result).toEqual({
      rewritten: "npx -y fake build --quiet",
      original: "npx -y fake build",
    });
  });
});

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

describe("planBashFilter — allowRewrite gate", () => {
  test("allowRewrite: false → filter resolved but command untouched, no rewrite claim", () => {
    const plan = planBashFilter("git log", { allowRewrite: false });
    expect(plan.filter?.name).toBe("git-log");
    expect(plan.rewrite).toBeNull();
    expect(plan.effectiveCommand).toBe("git log");
  });

  test("allowRewrite: false → trailing reducer pipe is not stripped either", () => {
    const plan = planBashFilter("git status | tail -40", { allowRewrite: false });
    expect(plan.effectiveCommand).toBe("git status | tail -40");
    expect(plan.rewrite).toBeNull();
  });

  test("rewrite preserves quoted-argument whitespace verbatim", () => {
    // args.join(' ') would collapse the double space inside the quotes; the
    // rewritten command is executed, so it must stay byte-identical.
    const plan = planBashFilter('git log --grep="a  b"');
    expect(plan.rewrite?.to).toBe('git log --oneline --grep="a  b"');
  });
});

describe("exitCodeAfterRewrite", () => {
  test("a stripped reducer reports the status the model's pipeline would have", () => {
    // No `pipefail` anywhere in the bash provider, so `make lint | tail -40`
    // exits with tail's 0 however badly `make lint` failed. Reporting the base's
    // 2 turned a success into a tool error — which then skipped the filter and
    // handed back everything the `| tail -40` was there to cut.
    const plan = planBashFilter("make lint | tail -40");
    expect(plan.droppedReducer).toEqual({ text: "tail -40", lines: 40 });
    expect(exitCodeAfterRewrite(plan, 2)).toBe(0);
  });

  test("every other plan keeps the real status", () => {
    expect(exitCodeAfterRewrite(planBashFilter("make lint"), 2)).toBe(2);
    // `git log` → `git log --oneline` is a flag rewrite: same process, same exit.
    expect(exitCodeAfterRewrite(planBashFilter("git log"), 2)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Trailing reducer pipe (`| tail -N` / `| cat`) per filter family.
//
// `tail`/`cat` consume all stdin, so `BASE | tail -N` runs BASE identically —
// the trailing reducer should be stripped and the BASE filter applied. We assert
// this holds for ~3 representative commands of every filter family, across the
// tail/`tail -n N`/cat reducer variants. `head` is NOT stripped (SIGPIPE).
// ---------------------------------------------------------------------------

describe("trailing reducer pipe — per family", () => {
  // [family label, expected filter name, [representative base commands]]
  const FAMILIES: Array<[string, string, string[]]> = [
    ["pkg/bundle", "bundle-install", ["bundle install"]],
    ["tests/pytest", "pytest", ["pytest", "pytest -q", "pytest tests/"]],
    ["tests/rspec", "rspec", ["rspec", "rspec spec/", "rspec --format progress"]],
    ["tests/go", "go-test", ["go test ./...", "go test -run X", "go test -v"]],
    ["tests-js/bun", "bun-test", ["bun test", "bun test src/x", "bun test --coverage"]],
    ["tests-js/jest", "jest", ["jest", "jest --ci", "jest path/to/x"]],
    ["tests-js/vitest", "vitest", ["vitest", "vitest run", "vitest --coverage"]],
    ["tsc", "tsc", ["tsc", "tsc --noEmit", "tsc -p tsconfig.json"]],
    ["system/ps", "ps-aux", ["ps aux"]],
    ["system/df", "df", ["df -h", "df", "df -h /"]],
    ["system/du", "du", ["du -sh .", "du -h", "du -sh node_modules"]],
    ["system/find", "find", ["find . -name x", "find src -type f", "find . -maxdepth 2"]],
    ["linters/rubocop", "rubocop", ["rubocop", "rubocop -a", "rubocop app/"]],
    ["linters/ruff", "ruff-check", ["ruff check", "ruff check .", "ruff check src/"]],
    ["linters/mypy", "mypy", ["mypy", "mypy .", "mypy src/"]],
    ["ls", "ls-la", ["ls -la", "ls -la src", "ls -la /tmp"]],
    ["grep", "grep-rg", ["grep -r foo .", "rg foo", "rg -n pattern src/"]],
    ["git/log", "git-log", ["git log", "git log --stat", "git log -n 20"]],
    ["git/status", "git-status", ["git status", "git status -v"]],
    ["git/diff", "git-diff", ["git diff", "git diff HEAD~1", "git diff --cached"]],
    ["gh/pr", "gh-pr-list", ["gh pr list", "gh pr list --state open"]],
    ["vcs/jj", "jj", ["jj log", "jj status", "jj diff"]],
    ["java/gradle", "gradle", ["gradle build", "gradle test", "gradle :app:assemble", "gradle clean build"]],
    ["java/mvn", "mvn", ["mvn package", "mvn test", "mvn clean install"]],
    ["iac/terraform", "terraform", ["terraform plan", "terraform apply"]],
    ["cargo/test", "cargo-test", ["cargo test", "cargo test --release", "cargo test foo"]],
    ["cargo/build", "cargo-build", ["cargo build", "cargo build --release"]],
    ["go/build", "go-build", ["go build ./...", "go build", "go build -v ./..."]],
    ["containers/ps", "docker-ps", ["docker ps", "docker ps -a"]],
    ["network/curl", "curl-plain", ["curl http://x", "curl https://api/y"]],
    ["js-pkg/npm-run", "npm-run", ["npm run build", "npm run test", "npm run lint"]],
  ];

  // Reducer suffixes that MUST be stripped (tail/cat, all lossless).
  const STRIP_VARIANTS = ["| tail -40", "| tail -n 5", "| cat"];

  for (const [label, expectedFilter, bases] of FAMILIES) {
    for (const base of bases) {
      test(`${label}: \`${base}\` resolves filter through tail/cat`, () => {
        // Sanity: the bare base resolves to the expected family filter.
        expect(findFilterForCommand(base)?.name).toBe(expectedFilter);

        for (const suffix of STRIP_VARIANTS) {
          const piped = `${base} ${suffix}`;
          // Filter is resolved against the base despite the trailing reducer.
          expect(findFilterForCommand(piped)?.name).toBe(expectedFilter);
          // The planner strips the reducer and runs the base raw, recording the rewrite.
          const plan = planBashFilter(piped);
          expect(plan.filter?.name).toBe(expectedFilter);
          expect(plan.effectiveCommand).toBe(base);
          expect(plan.rewrite).toEqual({ from: piped, to: base });
        }

        // `head` is never stripped — the command runs untouched (SIGPIPE early-exit guard).
        const headPiped = `${base} | head -40`;
        const headPlan = planBashFilter(headPiped);
        expect(headPlan.effectiveCommand).toBe(headPiped);
        expect(headPlan.rewrite).toBeNull();
      });
    }
  }
});
