// The Bash output filter findings of the 2026-11-29..12-01 census (F1–F7),
// replayed through the filter's public entry points. Each `census 12-01 F<n>`
// test states what the fix must produce and is red on main for the reason the
// census measured; each `F<n> control` pins behaviour that holds today and
// must keep holding. Commands are verbatim from the census corpus
// (calls-0901.jsonl); stdout is rebuilt from what the model was shown.
//
// The plan's two rules for this area: the filter never hands back less than
// the model asked for, nor more bytes than the model's own command would print.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { groupMatchLines } from "src/tools/shared/outputFilter/Bash/groupMatchLines.js";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { isModelDirectedRead } from "src/tools/shared/outputFilter/Bash/readLane.js";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";

// The developer's own `~/.claudin` may hold user filters; none of these cases
// is about them. The one-cut switch is read per call: pin its default.
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR;
const priorOneCut = process.env.CLAUDIN_BASH_ONE_CUT;
let configDir = "";

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), "census1201-filter-"));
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

const run = (command: string, raw: string, exitCode = 0) =>
  applyBashFilterToStdout(raw, false, planBashFilter(command), exitCode);

/** Distinct, digit-free, non-path lines: nothing but the cap can touch them. */
const prose = (n: number, tag = "row") =>
  Array.from(
    { length: n },
    (_, i) => `${tag} ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))} value`,
  ).join("\n") + "\n";

/** What `| tail -n` prints: the model's own baseline for a stripped reducer. */
const tailLines = (raw: string, n: number) =>
  raw.replace(/\n$/, "").split("\n").slice(-n).join("\n") + "\n";

const linesOf = (raw: string) => raw.split("\n").filter(line => line !== "");

describe("F1 the floor's digit-template collapse folds real data", () => {
  // 1112602b#3617, 2026-11-30 (main): came back with two `(7 updates)` lines;
  // the model re-ran it with `| tr '\n' ' '` to see the rows.
  const cmd = `sed -n '1090,1110p' ~/.cache/oauth-browser.log | grep -E '^[0-9]{2}:[0-9]{2}:[0-9]{2} argc' | awk '{print NR": "$1" "substr($3,1,60)}'`;
  const times = ["12:03:31", "19:59:47", "00:02:58", "00:05:12", "00:09:44", "00:11:03", "00:13:27", "00:15:50", "00:18:09", "00:21:29", "01:04:16", "01:06:31", "01:08:02", "01:10:45", "01:12:19", "01:14:58", "01:17:36"];
  const url = (i: number) =>
    i < 2
      ? "https://claude.com/cai/oauth/authorize?code=true&client"
      : i === 9
        ? "https://accounts.google.com/o/oauth2/v2/auth?access_typ"
        : "https://auth.openai.com/oauth/authorize?response_type=c";
  const raw = times.map((t, i) => `${i + 1}: ${t} argv=${url(i)}`).join("\n") + "\n";

  test("census 12-01 F1: distinct timestamped rows are not folded into `(N updates)`", () => {
    const out = run(cmd, raw);
    expect(out).not.toContain("updates)");
    for (const line of linesOf(raw)) expect(out).toContain(line);
  });

  test("F1 control: a run of identical lines still folds to one with (×N)", () => {
    const out = run("python3 -m build", "Building wheel...\n" + "waiting for lock\n".repeat(6) + "done\n");
    expect(out).toContain("waiting for lock (×6)");
  });
});

describe("F2 the read lane refuses a plain read over one extra segment", () => {
  const branch = "fix/census-2026-12-01\n";
  const lsRows = Array.from(
    { length: 40 },
    (_, i) => `-rw-r--r-- 1 viudes viudes ${String(1000 + i * 37).padStart(6)} Dec  1 17:21 provider${String.fromCharCode(97 + (i % 26))}${i}.ts`,
  ).join("\n") + "\n";
  // Each raw stdout is what the command prints, long enough that the cap cuts
  // it today.
  const refused: ReadonlyArray<readonly [string, string, string]> = [
    // agent-a87adf81#4392
    ["head -c", "sed -n '1,400p' .claudin/rules/testing.md | head -c 20000", prose(400)],
    // agent-a33cd89f#6033
    ["git branch glue", "git branch --show-current && cat .claudin/rules/testing.md | head -200", branch + prose(200)],
    // agent-ac85fd8a#4296 shape
    ["2>&1 merge", "cat .claudin/rules/testing.md 2>&1 | head -150", prose(150)],
    // agent-ae3946f9#658 shape
    ["bounded ls", "ls -la src/providers/ | head -40; sed -n 1,60p src/providers/presets/providerConfig.ts", lsRows + prose(60, "line")],
  ];

  test.each(refused)("census 12-01 F2 (%s): `%s` comes back whole in <bash-output-read>", (_label, cmd, raw) => {
    expect(isModelDirectedRead(cmd)).toBe(true);
    expect(run(cmd, raw)).toBe(`<bash-output-read>${raw}</bash-output-read>`);
  });

  test("F2 control: the same read without the extra segment comes back whole", () => {
    const raw = prose(200);
    expect(run("cat .claudin/rules/testing.md | head -200", raw)).toBe(`<bash-output-read>${raw}</bash-output-read>`);
  });
});

describe("F3 one segment's spec cap applies to the whole chain", () => {
  // agent-a33cd89f#6062, 2026-11-29: cut by the du spec's 30+30.
  const cmd = `du -sh src 2>/dev/null; ls; python3 -c "import json;d=json.load(open('scripts/migrations/probes/census1126.json'));print(d.keys(), len(d['probes']))"; sed -n 1,60p scripts/migrations/break-probe.ts`;
  const raw =
    "18M\tsrc\n" +
    ["AGENTS.md", "bin", "bun.lock", "docs", "package.json", "scripts", "src", "tsconfig.json"].join("\n") +
    "\ndict_keys(['probes']) 41\n" +
    prose(60, "probe");

  test("census 12-01 F3: a 70-line mixed chain is not cut by du's 60-line cap", () => {
    const out = run(cmd, raw);
    expect(out).not.toContain("lines omitted");
    for (const line of linesOf(raw)) expect(out).toContain(line);
  });

  test("F3 control: du alone still takes its own cap", () => {
    const du = Array.from({ length: 200 }, (_, i) => `${i + 1}K\tsrc/dir${i}`).join("\n") + "\n";
    expect(findFilterForCommand("du -h src")?.name).toBe("du");
    expect(run("du -h src", du)).toContain("lines omitted");
  });
});

describe("F4 the path keep does not keep `ls -l` rows or directory headers", () => {
  // agent-ae3946f9#644, 2026-12-01: cut mid-listing, then listed again twice.
  const cmd =
    "cd /home/viudes/projects/onekey; ls -la .claudin; echo ---; ls -la app-monorepo | tail -n +40; echo ---; ls -la app-modules firmware-pro firmware-classic1s; echo ---; ls -la firmware-updater-web/.github; echo ---; ls -la app-monorepo/.github app-monorepo/.husky app-monorepo/.agents app-monorepo/.claude app-monorepo/.codex app-monorepo/.cursor app-monorepo/.skillshare app-monorepo/.yarn";
  // Long names, so that neither listing is spared for its size.
  const LONG = "-of-a-long-name".repeat(6);
  const row = (name: string, i: number) =>
    `${i % 3 ? "-rw-r--r--" : "drwxr-xr-x"} 1 viudes viudes ${String(100 + i * 37).padStart(7)} Dec  1 17:21 ${name}`;
  const dir = (d: string, n: number) =>
    [
      `${d}:`,
      `total ${n * 4}`,
      ...Array.from({ length: n }, (_, i) => row(`${d.split("/").pop()}-entry-${String.fromCharCode(97 + (i % 26))}${i}${LONG}`, i)),
    ].join("\n");
  const raw =
    [dir(".claudin", 4), "---", dir("app-modules", 40), "", dir("firmware-pro", 40), "", dir("firmware-classic1s", 40), "---", dir("app-monorepo/.github", 20)].join("\n") + "\n";

  test("census 12-01 F4: every header and row of a 160-line `ls -la` listing is kept", () => {
    const out = run(cmd, raw);
    for (const header of [".claudin:", "app-modules:", "firmware-pro:", "firmware-classic1s:", "app-monorepo/.github:"]) {
      expect(out).toContain(header);
    }
    expect(out).toContain("firmware-pro-entry-t19");
    expect(out).toContain("firmware-classic1s-entry-n39");
  });

  test("F4 control: a listing of bare paths keeps every path", () => {
    const paths = Array.from({ length: 160 }, (_, i) => `src/area${i}/module${String.fromCharCode(97 + (i % 26))}${LONG}.ts`).join("\n") + "\n";
    const out = run("git ls-files; echo ---; git status --short | head", paths);
    expect(out).toContain("src/area80/modulec-of-a-long-name");
  });
});

describe("F5 the cap cuts whatever is over, with no slack", () => {
  // Wide, so that neither is spared for its size.
  const WIDE = "a row ".repeat(25);

  test("census 12-01 F5: 103 lines are not cut to 100 plus a notice", () => {
    const raw = prose(103, WIDE);
    const out = run("python3 scripts/report.py", raw);
    expect(out).not.toContain("lines omitted");
    for (const line of linesOf(raw)) expect(out).toContain(line);
  });

  test("F5 control: 400 lines are still cut", () => {
    expect(run("python3 scripts/report.py", prose(400, WIDE))).toContain("lines omitted");
  });
});

describe("F6 match grouping takes a grep -n number or a JSON line for a path", () => {
  test("census 12-01 F6: `grep -n | grep -n` output is not grouped under a bare line number", () => {
    // agent-a25e4bae#3067, 2026-11-30: came back as `2\n89-  'bedrock' …`.
    const nested = [
      "2:89-  'bedrock' | 'vertex' | 'gemini-vertex' | 'foundry',",
      "5:92-    label: string",
      "10:97-  bedrock: [",
      "src/providers/shims/gemini/endpoints.ts:28:export function isVertexGeminiBaseUrl(baseUrl: string | undefined): boolean {",
      "src/providers/shims/gemini/endpoints.ts-29-  if (!baseUrl) return false",
      "src/providers/shims/gemini/endpoints.ts-30-  try {",
    ].join("\n");
    expect(groupMatchLines(nested)).toBeNull();
  });

  test("census 12-01 F6: JSON lines are not split at a hyphenated model name", () => {
    // 1a3af3f8#1561, 2026-12-01: `gemini-4-hydrogen-high` split into `…(gemini` / `4-hydrogen-high…`.
    const json = [
      `result: {"subtype":"success","is_error":true,"num_turns":1,"result":"There's an issue with the selected model (gemini-4-hydrogen-high). It may not exist."}`,
      `block: text {"type":"text","text":"There's an issue with the selected model (gemini-4-hydrogen-high). It may not exist."}`,
      `block: text {"type":"text","text":"There's an issue with the selected model (gemini-4-hydrogen-high). It may not exist."}`,
    ].join("\n");
    expect(groupMatchLines(json)).toBeNull();
  });

  // `Makefile:12:` grouped until 2026-12-25. A path now needs a slash or an
  // extension, which is what keeps out a clock and the shell's `(eval):1:`.
  test("F6 control: git grep's rev:path lines still group, and a bare name stays as printed", () => {
    const body = "main:src/agent/QueryEngine.ts:12:a\nmain:src/agent/QueryEngine.ts:40:b\nmain:src/mcp/a.ts:7:c";
    expect(groupMatchLines(body)).toBe("--- main:src/agent/QueryEngine.ts ---\n12:a\n40:b\nmain:src/mcp/a.ts:7:c");
    expect(groupMatchLines("Makefile:12:all:\nMakefile:30:test:\nMakefile:31:x\nsrc/a.ts:1:x")).toBeNull();
  });
});

describe("F7 rewrite markers cost more than the output they replace", () => {
  // 2026-12-01 (main): `✓ bun test: all tests passed` inside a 259-char
  // marker, where bun's own last 5 lines are ~95.
  const cmd = "bun test src/agent/prompts/ src/agent/outputStyles/ 2>&1 | tail -5";
  const raw = "bun test v1.3.11 (af24e281)\n\n 41 pass\n 0 fail\n 96 expect() calls\nRan 41 tests across 3 files. [412.00ms]\n";

  test("census 12-01 F7: a stripped `| tail -N` comes back no larger than the tail it replaced", () => {
    const out = run(cmd, raw);
    expect(out.length).toBeLessThanOrEqual(tailLines(raw, 5).length);
  });

  test("census 12-01 F7: no marker carries an `original=` attribute", () => {
    expect(run(cmd, raw)).not.toContain("original=");
    // Filter only: today this prints `original=""`.
    expect(run("python3 scripts/report.py", prose(400))).not.toContain("original=");
  });

  test("F7 control: a failing run behind `| tail -N` still discloses its exit code", () => {
    const fail = "bun test v1.3.11\n\nfail.test.ts:\n(fail) adds [0.2ms]\n 0 pass\n 1 fail\nRan 1 test across 1 file. [9.00ms]\n";
    const out = run("bun test ./fail.test.ts 2>&1 | tail -5", fail, 1);
    expect(out).toContain('exit="1"');
    expect(out).toContain("1 fail");
  });
});
