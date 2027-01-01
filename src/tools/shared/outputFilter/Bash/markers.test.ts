import { describe, expect, test } from "bun:test";
import {
  stripOutputMarkers,
  wrapFileRead,
  wrapStdoutWithMarkers,
} from "src/tools/shared/outputFilter/Bash/markers.js";
import type { PipelineResult } from "src/tools/shared/outputFilter/Bash/types.js";

/** A pipeline that left its input as it was. */
const unchanged = (body: string): PipelineResult => ({
  body,
  applied: [],
  shortCircuited: false,
  reductionPct: 0,
  originalLines: 1,
  bodyLines: 1,
});

describe("wrapStdoutWithMarkers", () => {
  test("passes through when the pipeline applied nothing", () => {
    expect(wrapStdoutWithMarkers("hello", unchanged("hello"))).toBe("hello");
  });

  test("wraps what the pipeline changed in bash-output-filtered", () => {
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
    const result = wrapStdoutWithMarkers(raw, pipelineResult);
    expect(result).toContain("<bash-output-filtered");
    expect(result).toContain('reduction="50%"');
    expect(result).toContain('lines="8/40"');
    expect(result).toContain("</bash-output-filtered>");
  });

  test("does not double-wrap persisted-output", () => {
    const alreadyWrapped = "<persisted-output>content</persisted-output>";
    expect(wrapStdoutWithMarkers(alreadyWrapped, { ...unchanged("body"), applied: ["stripAnsi"] })).toBe(alreadyWrapped);
  });

  test("does not double-wrap bash-output-filtered", () => {
    const alreadyWrapped =
      '<bash-output-filtered original="" reduction="10%">body</bash-output-filtered>';
    expect(wrapStdoutWithMarkers(alreadyWrapped, { ...unchanged("body"), applied: ["stripAnsi"] })).toBe(alreadyWrapped);
  });

  test("does not double-wrap bash-output-rewritten", () => {
    const alreadyWrapped =
      '<bash-output-rewritten original="" actual="">body</bash-output-rewritten>';
    expect(wrapStdoutWithMarkers(alreadyWrapped, { ...unchanged("body"), applied: ["stripAnsi"] })).toBe(alreadyWrapped);
  });

  // The read tag is left out of the idempotency check on purpose: the filter
  // never runs twice over its own read, so raw output that opens with the tag
  // is a file holding it — a saved tool result the model cats — and it is cut
  // and marked like any other output.
  test("keeps the cut of output that merely opens with the read tag, and marks it", () => {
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
    expect(wrapStdoutWithMarkers(raw, pipelineResult)).toBe(
      `<bash-output-filtered lines="8/40" reduction="80%">${body}</bash-output-filtered>`,
    );
  });

  // A filter that trimmed less than the wrapper costs has nothing worth
  // disclosing: the tag exists to tell the model the output was ALREADY trimmed
  // so it does not pipe to head/tail, and that sentence is not worth paying for
  // when almost nothing came off. Five specs shipped net-negative this way.
  describe("a wrapper that costs more than the filter saved", () => {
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
      const out = wrapStdoutWithMarkers(raw, resultFor("keep me\n"));
      expect(out).toBe("keep me\n");
      expect(out).not.toContain("<bash-output-filtered");
    });

    // The body, never the raw input. `replace` rules EDIT content rather than
    // merely shorten it — one of them redacts a matched secret at equal length —
    // so falling back to rawStdout to save bytes hands the secret back.
    test("keeps an equal-length content edit that saved no bytes at all", () => {
      const raw = "token=secret\n";
      const out = wrapStdoutWithMarkers(raw, resultFor("token=XXXXXX\n"));
      expect(out).toBe("token=XXXXXX\n");
      expect(out).not.toContain("secret");
    });

    test("is kept once the saving exceeds it", () => {
      const raw = `keep me\n${"drop me\n".repeat(40)}`;
      const out = wrapStdoutWithMarkers(raw, resultFor("keep me\n"));
      expect(out).toContain("<bash-output-filtered");
      expect(out.length).toBeLessThan(raw.length);
    });
  });

  test("a filter-only body larger than the raw output keeps the marker", () => {
    const out = wrapStdoutWithMarkers("x\nx\n", {
      body: "x (×2)\n",
      applied: ["collapseRuns"],
      shortCircuited: false,
      reductionPct: 0,
      originalLines: 2,
      bodyLines: 1,
    });
    expect(out).toStartWith('<bash-output-filtered lines="1/2"');
  });
});

describe("stripOutputMarkers", () => {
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

  // Nothing writes this one since 2027-01-02; transcripts from before hold it.
  const REWRITTEN = '<bash-output-rewritten actual="git status --porcelain --branch">## main...origin/main\n</bash-output-rewritten>';

  test("unwraps a bash-output-rewritten wrapper to its body", () => {
    expect(stripOutputMarkers(REWRITTEN)).toBe("## main...origin/main\n");
  });

  test("unwraps a bash-output-filtered wrapper to its body", () => {
    const wrapped = wrapStdoutWithMarkers(RAW_LISTING, PIPELINE_RESULT);
    expect(wrapped).toContain("<bash-output-filtered");
    expect(stripOutputMarkers(wrapped)).toBe("[d] .");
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
    const once = stripOutputMarkers(REWRITTEN);
    expect(stripOutputMarkers(once)).toBe(once);
  });

  test("leaves a tag-like substring in the body untouched (anchored)", () => {
    // Not a real wrapper — the tag is only in the middle of the body, so the
    // whole-string anchor must not match and strip it.
    const body = "before <bash-output-filtered original=''>x</bash-output-filtered> after";
    expect(stripOutputMarkers(body)).toBe(body);
  });

  test("tolerates surrounding whitespace around the wrapper", () => {
    expect(stripOutputMarkers(`\n  ${REWRITTEN}  \n`)).toBe("## main...origin/main\n");
  });
});
