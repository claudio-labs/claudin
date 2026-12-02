import { describe, expect, test } from "bun:test";
import {
  keepLastLines,
  stripOutputMarkers,
  wrapFileRead,
  wrapStdoutWithMarkers,
} from "src/tools/shared/outputFilter/Bash/markers.js";
import type { PipelineResult, PreExecPlan } from "src/tools/shared/outputFilter/Bash/types.js";

const NO_FILTER_PLAN: PreExecPlan = {
  effectiveCommand: "npm install",
  filter: null,
  rewrite: null,
};

describe("wrapStdoutWithMarkers", () => {
  test("passes through when no rewrite and no filter", () => {
    expect(wrapStdoutWithMarkers("hello", NO_FILTER_PLAN, null)).toBe("hello");
  });

  test("wraps with bash-output-rewritten for rewrite only", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "docker build --progress=plain .",
      filter: null,
      rewrite: {
        from: "docker build .",
        to: "docker build --progress=plain .",
      },
    };
    const result = wrapStdoutWithMarkers("output", plan, null);
    expect(result).toContain("<bash-output-rewritten");
    expect(result).toContain("actual=");
    // The model wrote the command it sent; the marker names only what ran.
    expect(result).not.toContain("original=");
    expect(result).toContain("</bash-output-rewritten>");
  });

  test("discloses the real exit code a reducer strip hid from the verdict", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "make lint",
      filter: null,
      rewrite: { from: "make lint | tail -40", to: "make lint" },
      droppedReducer: { text: "tail -40", lines: 40 },
    };
    // The result is reported as a success (the model's own pipeline would have
    // exited 0), so the base's failure has to show up somewhere.
    expect(wrapStdoutWithMarkers("output", plan, null, 2)).toContain('exit="2"');
    expect(wrapStdoutWithMarkers("output", plan, null, 0)).not.toContain("exit=");
  });

  test("a rewrite that hid nothing carries no exit attribute", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "git log --oneline",
      filter: null,
      rewrite: { from: "git log", to: "git log --oneline" },
    };
    // No reducer was dropped, so the exit code reached the caller intact.
    expect(wrapStdoutWithMarkers("output", plan, null, 2)).not.toContain("exit=");
  });

  test("wraps with bash-output-filtered for filter only", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "npm install",
      filter: { name: "npm", matchCommand: /^npm$/ },
      rewrite: null,
    };
    // The attributes have to describe the two strings actually passed in: the
    // wrapper is only emitted when it costs less than the filter saved, so a
    // body LONGER than the raw input would (rightly) take the suppression path.
    const raw = Array.from({ length: 40 }, (_, i) => `line ${i} of npm noise`).join("\n");
    const body = raw.split("\n").slice(0, 8).join("\n");
    const pipelineResult: PipelineResult = {
      body,
      applied: ["stripAnsi"],
      shortCircuited: false,
      reductionPct: 50,
      originalLines: 40,
      bodyLines: 8,
    };
    const result = wrapStdoutWithMarkers(raw, plan, pipelineResult);
    expect(result).toContain("<bash-output-filtered");
    expect(result).toContain('reduction="50%"');
    expect(result).toContain('lines="8/40"');
    expect(result).toContain("</bash-output-filtered>");
  });

  test("wraps with both markers when rewrite and filter", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "docker build --progress=plain .",
      filter: { name: "docker", matchCommand: /^docker$/ },
      rewrite: {
        from: "docker build .",
        to: "docker build --progress=plain .",
      },
    };
    const pipelineResult: PipelineResult = {
      body: "filtered",
      applied: ["stripAnsi"],
      shortCircuited: false,
      reductionPct: 30,
      originalLines: 20,
      bodyLines: 5,
    };
    const result = wrapStdoutWithMarkers("raw", plan, pipelineResult);
    expect(result).toContain("<bash-output-filtered");
    expect(result).toContain("actual=");
    expect(result).toContain('reduction="30%"');
    expect(result).toContain('lines="5/20"');
  });

  test("does not double-wrap persisted-output", () => {
    const alreadyWrapped = "<persisted-output>content</persisted-output>";
    expect(wrapStdoutWithMarkers(alreadyWrapped, NO_FILTER_PLAN, null)).toBe(
      alreadyWrapped,
    );
  });

  test("does not double-wrap bash-output-filtered", () => {
    const alreadyWrapped =
      '<bash-output-filtered original="" reduction="10%">body</bash-output-filtered>';
    const plan: PreExecPlan = {
      effectiveCommand: "npm install",
      filter: { name: "npm", matchCommand: /^npm$/ },
      rewrite: null,
    };
    expect(wrapStdoutWithMarkers(alreadyWrapped, plan, null)).toBe(
      alreadyWrapped,
    );
  });

  test("does not double-wrap bash-output-rewritten", () => {
    const alreadyWrapped =
      '<bash-output-rewritten original="" actual="">body</bash-output-rewritten>';
    expect(wrapStdoutWithMarkers(alreadyWrapped, NO_FILTER_PLAN, null)).toBe(
      alreadyWrapped,
    );
  });

  // The read tag is left out of the idempotency check on purpose: the filter
  // never runs twice over its own read, so raw output that opens with the tag
  // is a file holding it — a saved tool result the model cats — and it is cut
  // and marked like any other output.
  test("keeps the cut of output that merely opens with the read tag, and marks it", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "cat saved.txt",
      filter: { name: "cat", matchCommand: /^cat$/ },
      rewrite: null,
    };
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i} of a saved read`);
    const raw = `<bash-output-read>${lines.join("\n")}</bash-output-read>`;
    const body = raw.split("\n").slice(0, 8).join("\n");
    const pipelineResult: PipelineResult = {
      body,
      applied: ["cap"],
      shortCircuited: false,
      reductionPct: 80,
      originalLines: 40,
      bodyLines: 8,
    };
    expect(wrapStdoutWithMarkers(raw, plan, pipelineResult)).toBe(
      `<bash-output-filtered lines="8/40" reduction="80%">${body}</bash-output-filtered>`,
    );
  });

  test("escapes XML special characters in attributes", () => {
    const plan: PreExecPlan = {
      effectiveCommand: 'cmd "other"',
      filter: null,
      rewrite: { from: "cmd", to: 'cmd "other"' },
    };
    const result = wrapStdoutWithMarkers("output", plan, null);
    expect(result).toContain("&quot;");
  });

  test("truncates a long actual attribute", () => {
    const longCmd = "x".repeat(300);
    const plan: PreExecPlan = {
      effectiveCommand: longCmd,
      filter: null,
      rewrite: { from: "short", to: longCmd },
    };
    const result = wrapStdoutWithMarkers("output", plan, null);
    // Attribute should be truncated to ~200 chars + ellipsis
    expect(result).toContain("…");
  });

  // A filter that trimmed less than the wrapper costs has nothing worth
  // disclosing: the tag exists to tell the model the output was ALREADY trimmed
  // so it does not pipe to head/tail, and that sentence is not worth paying for
  // when almost nothing came off. Five specs shipped net-negative this way.
  describe("a wrapper that costs more than the filter saved", () => {
    const spec = { name: "tiny", matchCommand: /^tiny$/ };
    const plan: PreExecPlan = {
      effectiveCommand: "tiny",
      filter: spec,
      rewrite: null,
    };
    const resultFor = (body: string): PipelineResult => ({
      body,
      applied: ["stripLinesMatching"],
      shortCircuited: false,
      reductionPct: 1,
      originalLines: 2,
      bodyLines: 1,
    });

    test("is dropped, and the filtered body is returned bare", () => {
      const raw = "keep me\ndrop me\n";
      const out = wrapStdoutWithMarkers(raw, plan, resultFor("keep me\n"));
      expect(out).toBe("keep me\n");
      expect(out).not.toContain("<bash-output-filtered");
    });

    // The body, never the raw input. `replace` rules EDIT content rather than
    // merely shorten it — one of them redacts a matched secret at equal length —
    // so falling back to rawStdout to save bytes hands the secret back.
    test("keeps an equal-length content edit that saved no bytes at all", () => {
      const raw = "token=secret\n";
      const out = wrapStdoutWithMarkers(raw, plan, resultFor("token=XXXXXX\n"));
      expect(out).toBe("token=XXXXXX\n");
      expect(out).not.toContain("secret");
    });

    test("is kept once the saving exceeds it", () => {
      const raw = `keep me\n${"drop me\n".repeat(40)}`;
      const out = wrapStdoutWithMarkers(raw, plan, resultFor("keep me\n"));
      expect(out).toContain("<bash-output-filtered");
      expect(out.length).toBeLessThan(raw.length);
    });

    // A rewrite marker names the command that actually RAN, which the model
    // cannot infer from the output. That is not a trade against bytes.
    test("does not apply to a rewrite marker, however small the output", () => {
      const rewritePlan: PreExecPlan = {
        effectiveCommand: "git log --oneline",
        filter: null,
        rewrite: { from: "git log", to: "git log --oneline" },
      };
      expect(wrapStdoutWithMarkers("a\n", rewritePlan, null)).toContain(
        "<bash-output-rewritten",
      );
    });
  });

  // Census 12-01 (F7): the marker on a stripped `| tail -N` was exempt from
  // the size rule, and cost more than the model's own tail on 811 results.
  // Its baseline is that tail: what the model's command would have printed.
  describe("a stripped reducer weighs the marker against the model's own tail", () => {
    const plan: PreExecPlan = {
      effectiveCommand: "bun test",
      filter: { name: "bun-test", matchCommand: /^bun test$/ },
      rewrite: { from: "bun test 2>&1 | tail -5", to: "bun test" },
      droppedReducer: { text: "tail -5", lines: 5 },
    };
    const raw = "bun test v1.3.11\n\n 41 pass\n 0 fail\n 96 expect() calls\nRan 41 tests across 3 files. [412.00ms]\n";
    const sentinel: PipelineResult = {
      body: "✓ bun test: all tests passed",
      applied: ["matchOutput"],
      shortCircuited: true,
      reductionPct: 70,
      originalLines: 6,
      bodyLines: 1,
    };

    test("a marker larger than the tail is dropped, and the body comes back bare", () => {
      const out = wrapStdoutWithMarkers(raw, plan, sentinel, 0);
      expect(out).toBe("✓ bun test: all tests passed");
    });

    test("a marker smaller than the tail is kept", () => {
      const long = Array.from({ length: 200 }, (_, i) => `ok test number ${i}`).join("\n") + "\n";
      const wide: PreExecPlan = { ...plan, droppedReducer: { text: "tail -150", lines: 150 } };
      const out = wrapStdoutWithMarkers(long, wide, { ...sentinel, originalLines: 200 }, 0);
      expect(out).toStartWith('<bash-output-filtered actual="bun test" lines="1/200"');
    });

    test("the baseline is the tail, not the raw output", () => {
      // Far smaller than the 200 raw lines, larger than the two the tail keeps.
      const long = Array.from({ length: 200 }, (_, i) => `ok test number ${i}`).join("\n") + "\n";
      const narrow: PreExecPlan = { ...plan, droppedReducer: { text: "tail -2", lines: 2 } };
      const out = wrapStdoutWithMarkers(long, narrow, { ...sentinel, originalLines: 200 }, 0);
      expect(out).toBe("✓ bun test: all tests passed");
    });

    test("a failure keeps the marker, whatever it costs", () => {
      const out = wrapStdoutWithMarkers(raw, plan, { ...sentinel, body: " 1 fail" }, 1);
      expect(out).toContain('exit="1"');
      expect(out).toContain('actual="bun test"');
    });

    test("a rewrite marker alone, over output the tail would print whole, is dropped", () => {
      const out = wrapStdoutWithMarkers(" 41 pass\n", plan, null, 0);
      expect(out).toBe(" 41 pass\n");
    });

    // Review 12-01: dropping the tag is only a saving when the body it leaves
    // is itself no larger than the tail. A body that outweighs the tail — a
    // run the floor collapsed to `line (×N)` at the very end, where the tail
    // kept two short repeats — went out bare: more bytes than the model's own
    // command, and nothing saying the output was not what that command prints.
    test("a body larger than the tail keeps the marker", () => {
      const raw = `${"ok test number 1\n".repeat(40)}summary\nx\nx\nx\n`;
      const two: PreExecPlan = { ...plan, droppedReducer: { text: "tail -2", lines: 2 } };
      const body = "summary\nx (×3)\n";
      expect(body.length).toBeGreaterThan(keepLastLines(raw, 2).length);
      const out = wrapStdoutWithMarkers(raw, two, { ...sentinel, body, applied: ["collapseRuns"], shortCircuited: false }, 0);
      expect(out).toStartWith('<bash-output-filtered actual="bun test"');
      expect(out).toContain(body);
    });
  });

  test("a filter-only body larger than the raw output keeps the marker", () => {
    const plan: PreExecPlan = { effectiveCommand: "tiny", filter: { name: "tiny", matchCommand: /^tiny$/ }, rewrite: null };
    const out = wrapStdoutWithMarkers("x\nx\n", plan, {
      body: "x (×2)\n",
      applied: ["collapseRuns"],
      shortCircuited: false,
      reductionPct: 0,
      originalLines: 2,
      bodyLines: 1,
    });
    expect(out).toStartWith('<bash-output-filtered lines="1/2"');
  });

  test("a filter-only marker carries no original attribute", () => {
    const plan: PreExecPlan = { effectiveCommand: "tiny", filter: { name: "tiny", matchCommand: /^tiny$/ }, rewrite: null };
    const raw = `keep me\n${"drop me\n".repeat(40)}`;
    const out = wrapStdoutWithMarkers(raw, plan, {
      body: "keep me\n",
      applied: ["stripLinesMatching"],
      shortCircuited: false,
      reductionPct: 97,
      originalLines: 41,
      bodyLines: 1,
    });
    expect(out).toStartWith('<bash-output-filtered lines="1/41"');
  });
});

// What `tail -N` prints: the marker's baseline for a stripped reducer.
describe("keepLastLines", () => {
  test("keeps the last N lines and the trailing newline", () => {
    expect(keepLastLines("a\nb\nc\n", 2)).toBe("b\nc\n");
    expect(keepLastLines("a\nb\nc", 2)).toBe("b\nc");
  });

  test("returns a body of N lines or fewer unchanged", () => {
    expect(keepLastLines("a\nb\n", 2)).toBe("a\nb\n");
    expect(keepLastLines("a", 5)).toBe("a");
  });
});

describe("stripOutputMarkers", () => {
  const REWRITE_PLAN: PreExecPlan = {
    effectiveCommand: "git status --porcelain --branch",
    filter: null,
    rewrite: { from: "git status", to: "git status --porcelain --branch" },
  };
  const FILTER_PLAN: PreExecPlan = {
    effectiveCommand: "ls -la",
    filter: { name: "ls", matchCommand: /^ls$/ },
    rewrite: null,
  };
  const PIPELINE_RESULT: PipelineResult = {
    body: "[d] .",
    applied: ["ls"],
    shortCircuited: false,
    reductionPct: 73,
    originalLines: 39,
    bodyLines: 39,
  };
  /** A raw listing long enough that the wrapper pays for itself. */
  const RAW_LISTING = Array.from(
    { length: 39 },
    (_, i) => `drwxr-xr-x 1 dev dev 680 May  5 14:2${i % 10} entry-${i}`,
  ).join("\n");

  test("unwraps a bash-output-rewritten wrapper to its body", () => {
    const wrapped = wrapStdoutWithMarkers("## main...origin/main", REWRITE_PLAN, null);
    expect(wrapped).toContain("<bash-output-rewritten");
    expect(stripOutputMarkers(wrapped)).toBe("## main...origin/main");
  });

  test("unwraps a bash-output-filtered wrapper to its body", () => {
    const wrapped = wrapStdoutWithMarkers(RAW_LISTING, FILTER_PLAN, PIPELINE_RESULT);
    expect(wrapped).toContain("<bash-output-filtered");
    expect(stripOutputMarkers(wrapped)).toBe("[d] .");
  });

  test("round-trips a rewrite wrapper: strip(wrap(body)) === body", () => {
    // Rewrite-only wrapping preserves the raw stdout as the body (a filter
    // pipeline would substitute pipelineResult.body instead — covered above).
    const body = "line one\nline two\n";
    const wrapped = wrapStdoutWithMarkers(body, REWRITE_PLAN, null);
    expect(stripOutputMarkers(wrapped)).toBe(body);
  });

  // The TUI shows the read, and the read credit matches files against it.
  test("unwraps a bash-output-read wrapper to the bytes it holds", () => {
    const body = "=== src/a.ts\nimport os\n\n\ndef a():\n    return 1\n";
    expect(stripOutputMarkers(wrapFileRead(body))).toBe(body);
    expect(wrapFileRead(body)).toBe(`<bash-output-read>${body}</bash-output-read>`);
  });

  test("passes through output that has no wrapper", () => {
    expect(stripOutputMarkers("plain output")).toBe("plain output");
    expect(stripOutputMarkers("")).toBe("");
  });

  test("is idempotent (already-unwrapped stays unwrapped)", () => {
    const body = "## main...origin/main";
    const wrapped = wrapStdoutWithMarkers(body, REWRITE_PLAN, null);
    const once = stripOutputMarkers(wrapped);
    expect(stripOutputMarkers(once)).toBe(once);
  });

  test("leaves a tag-like substring in the body untouched (anchored)", () => {
    // Not a real wrapper — the tag is only in the middle of the body, so the
    // whole-string anchor must not match and strip it.
    const body = "before <bash-output-filtered original=''>x</bash-output-filtered> after";
    expect(stripOutputMarkers(body)).toBe(body);
  });

  test("tolerates surrounding whitespace around the wrapper", () => {
    const wrapped = `\n  ${wrapStdoutWithMarkers("body", REWRITE_PLAN, null)}  \n`;
    expect(stripOutputMarkers(wrapped)).toBe("body");
  });
});
