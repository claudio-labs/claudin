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

  test("groups a Windows path by its whole drive-qualified name", () => {
    expect(groupMatchLines("C:\\src\\Makefile:12:all:\nC:\\src\\Makefile:40:test:")).toBe(
      ["--- C:\\src\\Makefile ---", "12:all:", "40:test:"].join("\n"),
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

    test("a diff's sign, on a file that holds match lines of its own", () => {
      const diff = ["-src/a.ts:9:5: no-var", "-src/a.ts:10:5: no-var", "+src/a.ts:11:5: no-var", "+src/a.ts:12:5: no-var"].join("\n");
      expect(groupMatchLines(diff)).toBeNull();
    });

    test("more than a path can hold: one long line is not tried at every number in it", () => {
      const line = `${"x/".repeat(600)}a.ts`;
      expect(groupMatchLines(`${line}:1:a\n${line}:2:b`)).toBeNull();
    });

    test("the shell, speaking of a command it could not find", () => {
      expect(groupMatchLines("(eval):1: command not found: a\n(eval):2: command not found: b\n(eval):3: command not found: c")).toBeNull();
      expect(groupMatchLines("(eval):1:a\n(eval):2:b\n(eval):3:c\n(eval):4:d")).toBeNull();
      expect(groupMatchLines("zsh:1:a\nzsh:2:b\nzsh:3:c\nzsh:4:d\nzsh:5:e")).toBeNull();
    });
  });
});

describe("grouping and the cut", () => {
  const run = (stdout: string, command = "grep -rn match src | sort"): string =>
    stripOutputMarkers(applyBashFilterToStdout(stdout, false, planBashFilter(command, { allowRewrite: false })));
  /** Six files, 50 matches each: the cut takes the middle four whole and part of the other two. */
  const MATCHES = Array.from({ length: 300 }, (_, i) => `src/tools/file${Math.floor(i / 50)}.ts:${i + 1}:match ${i} ${"·".repeat(40)}`);

  const shownOf = (out: string): string[] => ungroup(out).filter((line) => !line.includes("lines omitted…"));

  test("every line a cut leaves is still under the file it came from", () => {
    const shown = shownOf(run(MATCHES.join("\n")));
    expect(shown).toHaveLength(100);
    expect(shown.filter((line) => !MATCHES.includes(line))).toEqual([]);
  });

  // Grouped before the cut, 230 headers were too many to spare, and the tail opened under another file's.
  test("so it is in a search over more files than a cut would name", () => {
    const lines = Array.from({ length: 900 }, (_, i) => `src/dir${Math.floor(i / 3)}/file.ts:${i}:match`);
    const out = run(["== types", ...lines, "== done"].join("\n"));
    expect(shownOf(out).filter((line) => !lines.includes(line))).toEqual(["== types", "== done"]);
    expect(out).toMatch(/…802 lines omitted… from 268 files$/m);
  });

  // Cut before it was grouped, a long search lost the names of the files in its middle.
  test("a cut names every file it takes lines from, once", () => {
    const files = Array.from({ length: 60 }, (_, i) => `src/tools/${"nested/".repeat(5)}dir${i}/file.ts`);
    const lines = files.flatMap((file, i) => Array.from({ length: 1 + (i % 10) }, (_, n) => `${file}:${n + 1}:match`));
    const sortedByText = [...lines].sort((a, b) => a.slice(-9).localeCompare(b.slice(-9)));
    for (const body of [lines, sortedByText, ["== types", ...lines, "== done"]]) {
      const marker = run(body.join("\n")).split("\n").filter((line) => line.includes("lines omitted…"));
      expect(marker).toHaveLength(1);
      const named = marker[0]!.replace(/^.* from /, "").split(", ");
      expect(new Set(named).size).toBe(named.length);
      expect(files.filter((file) => !named.includes(file) && !run(body.join("\n")).includes(`${file}`))).toEqual([]);
    }
  });

  test("a listing in front of a search keeps its names, and so does the search", () => {
    const listing = Array.from({ length: 190 }, (_, i) => `src/tools/listed${i}.ts`);
    const lines = Array.from({ length: 100 }, (_, i) => `src/dir${i}/file.ts:1:match ${"·".repeat(100)}`);
    const out = run([...listing, ...lines].join("\n"), "find src/tools -name '*.ts'; grep -rn match src | sort");
    expect(listing.filter((file) => !out.includes(file))).toEqual([]);
    expect(out).toContain("…40 lines omitted… from src/dir0/file.ts, src/dir1/file.ts, ");
  });

  test("a linter's cut names its files too, and leaves its lines as printed", () => {
    const out = run(MATCHES.join("\n"), "./scripts/lint.sh app");
    expect(out).toContain("…200 lines omitted… from src/tools/file0.ts, src/tools/file1.ts, src/tools/file2.ts, src/tools/file3.ts, src/tools/file4.ts\n");
    expect(out.split("\n").filter((line) => MATCHES.includes(line))).toHaveLength(100);
  });

  test("a listing of dated files keeps them all: a date is no line number", () => {
    const files = Array.from({ length: 150 }, (_, i) => `docs/2026-09-${String(i).padStart(3, "0")}-${"notes-".repeat(15)}.md`).join("\n");
    expect(run(files, "git ls-files docs | sort")).toBe(files);
  });

  test("the marker counts the lines the command printed, not the headers", () => {
    const body = Array.from({ length: 40 }, (_, i) => `src/tools/file${Math.floor(i / 4)}.ts:${i + 1}:match ${i}`).join("\n");
    const out = applyBashFilterToStdout(body, false, planBashFilter("grep -rn match src | sort", { allowRewrite: false }));
    expect(out).toStartWith('<bash-output-filtered lines="40/40"');
    expect(out.match(/^--- .* ---$|(?<=>)--- .* ---$/gm)).toHaveLength(10);
  });

  test("an error among the matches keeps its window, and the lines around it their files", () => {
    const said = "(eval):1: command not found: gsed";
    const body = [...MATCHES.slice(0, 150), said, ...MATCHES.slice(150)];
    const out = run(body.join("\n"));
    expect(out).toContain(said);
    expect(ungroup(out)).toContain(MATCHES[149]!);
    expect(ungroup(out)).toContain(MATCHES[150]!);
  });
});

describe("only what a search with line numbers prints is grouped", () => {
  const BODY = ["# log", "src/a.ts:1:one", "src/a.ts:2:two", "src/a.ts:3:three", ""].join("\n");
  const run = (command: string): string => applyBashFilterToStdout(BODY, false, planBashFilter(command, { allowRewrite: false }));

  test.each([
    ["behind a pipe", "cd sub && grep -rn 'a|b' src | grep -v test | sort"],
    ["flags last, a pipe in the pattern", 'echo "# log"; grep -E "a|b" -Rn src | sort'],
    ["in a function", 'G() { git grep -n -E "$1" main -- src; }; echo "# log"; G one; G two'],
    ["rg, spelled out", "bash -c 'rg --line-number x src' | sort"],
  ])("grouped: %s", (_, command) => {
    expect(run(command)).toContain("--- src/a.ts ---\n1:one\n2:two\n3:three");
  });

  // A `path:12:` from anything else is a file's own text, which the model edits from, or a linter's diagnostic.
  test.each([
    ["a file beside another command", "python3 --version; cat lint-baseline.txt"],
    ["a file through a filter", "cat lint-baseline.txt | grep -v x | head -n 40"],
    ["a file through a filter, beside another command", "python3 --version; cat lint-baseline.txt | grep -v x | head -n 40"],
    ["a file from a container", "docker exec app cat lint-baseline.txt"],
    ["a linter", "./scripts/lint.sh app"],
  ])("as printed: %s", (_, command) => {
    expect(stripOutputMarkers(run(command))).toBe(BODY);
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
  test("nor one that a search with no line numbers prints", () => {
    const notes = ["# notes", "src/a.ts:1:quoted", "src/a.ts:2:quoted", "src/a.ts:3:quoted", ""].join("\n");
    for (const command of ["grep -v '^$' notes.md | head -50", "grep -h . a.md b.md | head -50", 'cd docs && grep "" notes.md']) {
      expect(applyBashFilterToStdout(notes, false, planBashFilter(command, { allowRewrite: false }))).toContain(notes.trimEnd());
    }
  });

  test("a file is never touched, not even one that holds match lines", () => {
    expect(run("cat notes/hits.md", HITS)).toBe(`<bash-output-read>${HITS}</bash-output-read>`);
    const both = "grep -n match src/tools/file0.ts src/tools/file1.ts | head -200; sed -n 1,120p notes/hits.md";
    expect(run(both, HITS + HITS)).toBe(`<bash-output-read>${HITS}${HITS}</bash-output-read>`);
  });
});
