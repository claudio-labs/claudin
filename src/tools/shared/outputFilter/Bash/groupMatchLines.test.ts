import { describe, expect, test } from "bun:test";
import { groupMatchLines } from "src/tools/shared/outputFilter/Bash/groupMatchLines.js";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { stripOutputMarkers } from "src/tools/shared/outputFilter/Bash/markers.js";

const GREP = [
  "src/a.ts:12:const x = 1",
  "src/a.ts:40:const y = 2",
  "src/b.ts:7:const z = 3",
  "",
].join("\n");

const HEADER_RE = /^--- (.*) ---$/;
const NUMBERED_RE = /^(\d+)([:-])([\s\S]*)$/;

/** Every line as the command printed it, back from the grouped body. */
function ungroup(body: string): string[] {
  const out: string[] = [];
  let file: string | null = null;
  for (const line of body.split("\n")) {
    const header = HEADER_RE.exec(line);
    if (header) {
      file = header[1]!;
      continue;
    }
    const numbered = file === null ? null : NUMBERED_RE.exec(line);
    if (numbered) out.push(`${file}${numbered[2]}${numbered[1]}${numbered[2]}${numbered[3]}`);
    else {
      if (line !== "--") file = null;
      out.push(line);
    }
  }
  return out;
}

describe("groupMatchLines", () => {
  test("hoists a path its own lines repeat, and leaves a single match as it was", () => {
    expect(groupMatchLines(GREP)).toBe(
      ["--- src/a.ts ---", "12:const x = 1", "40:const y = 2", "src/b.ts:7:const z = 3", ""].join("\n"),
    );
  });

  test("keeps ripgrep's context lines, separator and all", () => {
    const raw = [
      "src/a.ts-11-// leading context",
      "src/a.ts:12:const x = 1",
      "src/a.ts-13-// trailing context",
      "--",
      "src/a.ts:90:const y = 2",
      "src/b.ts:7:const z = 3",
    ].join("\n");
    expect(groupMatchLines(raw)).toBe(
      [
        "--- src/a.ts ---",
        "11-// leading context",
        "12:const x = 1",
        "13-// trailing context",
        "--",
        "90:const y = 2",
        "src/b.ts:7:const z = 3",
      ].join("\n"),
    );
  });

  test("groups a Windows path by its whole drive-qualified name", () => {
    expect(groupMatchLines("C:\\src\\a.ts:12:const x = 1\nC:\\src\\a.ts:40:const y = 2")).toBe(
      ["--- C:\\src\\a.ts ---", "12:const x = 1", "40:const y = 2"].join("\n"),
    );
  });

  // The shortest reading of `docs/rfc-7231-headers.md:42:` is `docs/rfc` at
  // line 7231, a citation to a file that does not exist.
  test("a filename with a dash-wrapped number groups by the whole name, context lines too", () => {
    const raw = [
      "docs/rfc-7231-headers.md:42:Accept",
      "docs/rfc-7231-headers.md-43-Accept-Charset",
      "docs/rfc-7231-headers.md:99:Accept-Encoding",
    ].join("\n");
    expect(groupMatchLines(raw)).toBe(
      ["--- docs/rfc-7231-headers.md ---", "42:Accept", "43-Accept-Charset", "99:Accept-Encoding"].join("\n"),
    );
  });

  test("git grep's rev:path lines group by both", () => {
    expect(groupMatchLines("main:src/mcp/a.ts:7:c\nmain:src/mcp/a.ts:9:d")).toBe(
      ["--- main:src/mcp/a.ts ---", "7:c", "9:d"].join("\n"),
    );
  });

  test("a log file's match lines still group by the file, dates and all", () => {
    const raw = [
      // Line 12 whose text opens with `34:56`: the split at `:12:` is the
      // real one even though what follows looks like a clock.
      "logs/app.log:12:34:56 start",
      "logs/app.log:40:2026-09-28 14:20:00 stop",
    ].join("\n");
    expect(groupMatchLines(raw)).toBe(
      ["--- logs/app.log ---", "12:34:56 start", "40:2026-09-28 14:20:00 stop"].join("\n"),
    );
  });

  // Until 2026-12-25 one such line made the whole body come back ungrouped,
  // which is most bodies of a `grep …; echo …; grep …` chain.
  test("a line that is no match stays where it was and ends the run", () => {
    const raw = [
      "== handlers ==",
      "src/tools/a.ts:12:one",
      "src/tools/a.ts:40:two",
      "Binary file src/c.bin matches",
      "src/tools/a.ts:41:three",
      "src/tools/a.ts:42:four",
      "…30 lines omitted…",
      "src/tools/b.ts:7:five",
      "src/tools/b.ts:8:six",
    ].join("\n");
    expect(groupMatchLines(raw)).toBe(
      [
        "== handlers ==",
        "--- src/tools/a.ts ---",
        "12:one",
        "40:two",
        "Binary file src/c.bin matches",
        "--- src/tools/a.ts ---",
        "41:three",
        "42:four",
        "…30 lines omitted…",
        "--- src/tools/b.ts ---",
        "7:five",
        "8:six",
      ].join("\n"),
    );
  });

  // It used to gather a file's lines under one header, moving them past others.
  test("no line moves: a file that comes back later is not gathered with its first lines", () => {
    const raw = ["src/z.ts:9:first", "src/a.ts:2:second", "src/a.ts:1:third", "src/a.ts:5:fourth", "src/z.ts:1:back"].join("\n");
    expect(ungroup(groupMatchLines(raw)!)).toEqual(raw.split("\n"));
  });

  describe("what stands before the number is not a file", () => {
    test("a bare line number (`grep -n | grep -n`)", () => {
      expect(groupMatchLines("2:89-  'bedrock'\n5:92-  label\n2:95-  x\nsrc/a.ts:1:y\nsrc/a.ts:2:z")).toBeNull();
    });

    test("anything with a space, a quote or a brace in it", () => {
      expect(groupMatchLines('a "b (gemini-4-hydrogen-high)\na "b (gemini-4-x)\nsrc/a.ts:1:y')).toBeNull();
      expect(groupMatchLines("{x/-1-a\n{x/-2-b\n{x/:3:c")).toBeNull();
      expect(groupMatchLines("x/ y:1:a\nx/ y:2:b\nx/ y:3:c")).toBeNull();
    });

    test("a clock or a date, on a line that opens with one or holds one", () => {
      for (const raw of [
        "09-28T04:07:25 5m gap 0.1 call# 10\n09-28T04:34:57 5m gap 2.7 call# 7",
        "2025-12-31 23:59:00 stop\n2026-01-01 00:00:01 start\n2026-01-01 00:00:02 tick",
        "log/2025-12-31 23:59:00 stop\nlog/2025-12-31 23:59:01 stop\nlog/2025-12-31 23:59:02 stop",
        "2026/12/23-11:45:05 up\n2026/12/23-11:45:06 up\n2026/12/23-11:45:07 up",
        '{"at":"2026-12-18T20:05:34Z","a":1}\n{"at":"2026-12-18T20:05:35Z","a":2}\n{"at":"2026-12-18T20:05:36Z","a":3}',
      ]) {
        expect(groupMatchLines(raw)).toBeNull();
      }
    });

    // The regroup was borrowed from the Grep tool, where every line is rg's.
    // Here this log came back as a file named `2026/12/23 11`, line 45.
    test("a log line that reports an error", () => {
      const log = [
        "2026/12/23 11:45:05 goose: 20261127020327_partition.sql [up]: batch failed (ERROR: would overlap)",
        "2026/12/23 11:45:23 goose: 20261127020327_partition.sql [up]: batch failed (ERROR: would overlap)",
        "2026/12/23 11:45:41 goose: 20261127020327_partition.sql [up]: ok",
      ].join("\n");
      expect(groupMatchLines(log)).toBeNull();
    });

    // `fewer than half the lines carry a path` sends the body through a second
    // reading of every line, which has to hold the same line about what a path is.
    test("a listing's time column, in a body with few match lines", () => {
      const listing = Array.from({ length: 6 }, (_, i) => `  44${i} Dec 23 17:15:2${i} cache-break.diff`).join("\n");
      expect(groupMatchLines(listing)).toBeNull();
    });

    test("the shell, speaking of a command it could not find", () => {
      expect(groupMatchLines("(eval):1: command not found: a\n(eval):2: command not found: b\n(eval):3: command not found: c")).toBeNull();
      expect(groupMatchLines("(eval):1:a\n(eval):2:b\n(eval):3:c\n(eval):4:d")).toBeNull();
      expect(groupMatchLines("zsh:1:a\nzsh:2:b\nzsh:3:c\nzsh:4:d\nzsh:5:e")).toBeNull();
    });
  });

  describe("declines", () => {
    test("when no file repeats — there is no prefix to hoist", () => {
      expect(groupMatchLines("src/a.ts:1:x\nsrc/b.ts:2:y\nsrc/c.ts:3:z")).toBeNull();
    });

    test("on JSON, which has colons but no line numbers after them", () => {
      expect(groupMatchLines('{\n  "key_0": 0,\n  "key_1": 1\n}')).toBeNull();
    });

    test("on an empty body", () => {
      expect(groupMatchLines("")).toBeNull();
    });
  });

  test("an accepted body is always strictly shorter", () => {
    for (const raw of ["a.ts:1:\na.ts:2:\na.ts:3:", "a/b:1:x\na/b:2:y\na/b:3:z\na/b:4:w", GREP]) {
      const out = groupMatchLines(raw);
      expect(out).not.toBeNull();
      expect(out!.length).toBeLessThan(raw.length);
    }
  });
});

describe("grouping and the cut", () => {
  const run = (stdout: string): string =>
    stripOutputMarkers(applyBashFilterToStdout(stdout, false, planBashFilter("./scripts/search.sh", { allowRewrite: false })));
  /** Six files, 50 matches each: the cut takes the middle four whole and part of the other two. */
  const MATCHES = Array.from({ length: 300 }, (_, i) => `src/tools/file${Math.floor(i / 50)}.ts:${i + 1}:match ${i}`);

  // Grouped first, the cut took a header and left its lines under another file's.
  test("every line a cut leaves still belongs to the file it came from", () => {
    const out = run(MATCHES.join("\n"));
    expect(out).toContain("lines omitted…");
    expect(out).toContain("--- src/tools/file5.ts ---");
    const shown = ungroup(out).filter((line) => !line.includes("lines omitted…"));
    expect(shown).toHaveLength(100);
    expect(shown.filter((line) => !MATCHES.includes(line))).toEqual([]);
  });

  test("the cut reads the lines as printed, so an error among them keeps its window", () => {
    const said = "(eval):1: command not found: gsed";
    const body = [...MATCHES.slice(0, 150), said, ...MATCHES.slice(150)];
    const out = run(body.join("\n"));
    expect(out).toContain(said);
    expect(ungroup(out)).toContain(MATCHES[149]!);
    expect(ungroup(out)).toContain(MATCHES[150]!);
  });
});

describe("grouping and the reads that come back whole", () => {
  const HITS = `${Array.from({ length: 120 }, (_, i) => `src/tools/file${Math.floor(i / 60)}.ts:${i + 1}:match ${i}`).join("\n")}\n`;
  const run = (command: string, stdout: string): string =>
    applyBashFilterToStdout(stdout, false, planBashFilter(command, { allowRewrite: false }));

  // The bound is what brings a search here: one with no pipe is the `grep-rg` spec's.
  test("a search of named files is grouped, with every line of it", () => {
    const out = run("cd sub && grep -n match src/tools/file0.ts src/tools/file1.ts | head -200; echo done", `${HITS}done\n`);
    expect(out).toStartWith("<bash-output-read>--- src/tools/file0.ts ---\n1:match 0\n");
    expect(ungroup(stripOutputMarkers(out))).toEqual(`${HITS}done\n`.split("\n"));
  });

  // The model edits from these bytes, and the read credit looks for them.
  test("a file is never touched, not even one that holds match lines", () => {
    expect(run("cat notes/hits.md", HITS)).toBe(`<bash-output-read>${HITS}</bash-output-read>`);
    const both = "grep -n match src/tools/file0.ts src/tools/file1.ts | head -200; sed -n 1,120p notes/hits.md";
    expect(run(both, HITS + HITS)).toBe(`<bash-output-read>${HITS}${HITS}</bash-output-read>`);
  });
});
