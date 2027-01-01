import { describe, expect, test } from "bun:test";
import { useUserFilters } from "src/tools/shared/outputFilter/Bash/__testutils__/userFilters.js";
import { FLOOR_CAP_LINES, ONE_CUT_HEAD_LINES, ONE_CUT_TAIL_LINES } from "src/tools/shared/outputFilter/Bash/floor.js";
import { canonicalizeForMatching, findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";

useUserFilters();

describe("canonicalizeForMatching", () => {
  test("strips sudo prefix", () => {
    expect(canonicalizeForMatching("sudo apt update")).toBe("apt update");
  });

  test("strips time prefix", () => {
    expect(canonicalizeForMatching("time make build")).toBe("make build");
  });

  test("strips nice prefix", () => {
    expect(canonicalizeForMatching("nice npm test")).toBe("npm test");
  });

  test("strips multiple prefixes", () => {
    expect(canonicalizeForMatching("sudo time nice npm test")).toBe("npm test");
  });

  test("strips env assignments", () => {
    expect(canonicalizeForMatching("FOO=bar node server.js")).toBe(
      "node server.js",
    );
  });

  test("strips multiple env assignments", () => {
    expect(canonicalizeForMatching("A=1 B=2 npm test")).toBe("npm test");
  });

  test("strips env assignment with quoted value", () => {
    expect(canonicalizeForMatching("NODE_ENV=production node server.js")).toBe(
      "node server.js",
    );
  });

  test("returns command as-is without prefixes", () => {
    expect(canonicalizeForMatching("npm install")).toBe("npm install");
  });

  test("strips env assignment placed AFTER a wrapper prefix (interleaving)", () => {
    expect(canonicalizeForMatching("sudo FOO=1 git status")).toBe("git status");
  });

  test("strips runner prefixes", () => {
    expect(canonicalizeForMatching("npx eslint .")).toBe("eslint .");
    expect(canonicalizeForMatching("npx -y prettier --check .")).toBe(
      "prettier --check .",
    );
    expect(canonicalizeForMatching("bunx vitest run")).toBe("vitest run");
    expect(canonicalizeForMatching("poetry run pytest -x")).toBe("pytest -x");
    expect(canonicalizeForMatching("pipenv run pytest")).toBe("pytest");
    expect(canonicalizeForMatching("uv run ruff check .")).toBe("ruff check .");
    expect(canonicalizeForMatching("pnpm dlx prettier --check .")).toBe(
      "prettier --check .",
    );
    expect(canonicalizeForMatching("pnpm exec vitest run")).toBe("vitest run");
    expect(canonicalizeForMatching("yarn dlx prettier --check .")).toBe(
      "prettier --check .",
    );
  });

  test("strips runner nested behind env + wrapper prefixes", () => {
    expect(canonicalizeForMatching("sudo CI=1 npx eslint .")).toBe("eslint .");
    expect(canonicalizeForMatching("FOO=bar poetry run pytest")).toBe("pytest");
  });

  test("does not strip script-by-name runners (argument is not a tool)", () => {
    expect(canonicalizeForMatching("npm run lint")).toBe("npm run lint");
    expect(canonicalizeForMatching("pnpm run build")).toBe("pnpm run build");
    expect(canonicalizeForMatching("bun run dev")).toBe("bun run dev");
  });

  test("runner with unknown flag stops the strip (fail-open)", () => {
    // `uv run --with rich pytest` — we can't know where flags end; leave it,
    // verb becomes `--with` and no filter matches (raw passthrough).
    expect(canonicalizeForMatching("uv run --with rich pytest")).toBe(
      "--with rich pytest",
    );
  });
});

describe("findFilterForCommand", () => {
  test("returns null for unknown command", () => {
    expect(findFilterForCommand("some-unknown-tool --flag")).toBeNull();
  });

  test("runner-invoked tools resolve to the bare tool's filter", () => {
    expect(findFilterForCommand("poetry run pytest tests/")?.name).toBe("pytest");
    expect(findFilterForCommand("uv run ruff check .")?.name).toBe("ruff-check");
    expect(findFilterForCommand("uv run python -m pytest")?.name).toBe("pytest");
    expect(findFilterForCommand("bunx vitest run")?.name).toBe("vitest");
    expect(findFilterForCommand("npx -y prettier --check .")?.name).toBe("prettier");
    expect(findFilterForCommand("pnpm dlx prettier --check .")?.name).toBe("prettier");
    expect(findFilterForCommand("yarn dlx prettier --check .")?.name).toBe("prettier");
  });

  test("runner-invoked unknown tool → null (no false positives)", () => {
    expect(findFilterForCommand("npx some-unknown-tool --flag")).toBeNull();
    expect(findFilterForCommand("uv run --with rich pytest")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Chained commands — filter applied iff all matching segments share one filter
// ---------------------------------------------------------------------------

describe("findFilterForCommand — chained commands", () => {
  test.each([
    ["cd src && npm install", "npm-install"],
    ["cd src && pwd && ls -la", "ls"],
    ["git push; git push --tags", "git-push"],
    ["cd src\nnpm install", "npm-install"],
    ["test -d node_modules || npm install", "npm-install"],
  ])("one filter speaks for the chain: %s", (command, name) => {
    expect(findFilterForCommand(command)?.name).toBe(name);
  });

  test.each(["npm install && git push", "npm install\ngit push"])("two filters, and neither does: %s", (command) => {
    expect(findFilterForCommand(command)).toBeNull();
  });

  // Census 12-01 (F3): a spec's cap is sized for its own command's output, and
  // applied to a chain it cut the other programs' lines. The spec keeps its
  // stages; only its cap gives way to the floor's cut.
  test("a segment of a program no spec speaks for swaps the spec's cap for the floor's", () => {
    const du = findFilterForCommand("du -h src");
    expect(du).toMatchObject({ name: "du", maxLines: 60, headLines: 30, tailLines: 30 });
    const mixed = findFilterForCommand("du -sh src 2>/dev/null; python3 report.py");
    expect(mixed).toMatchObject({
      name: "du",
      maxLines: ONE_CUT_HEAD_LINES + ONE_CUT_TAIL_LINES,
      headLines: ONE_CUT_HEAD_LINES,
      tailLines: ONE_CUT_TAIL_LINES,
      spareErrors: true,
    });
    expect(mixed?.stripLinesMatching).toBe(du?.stripLinesMatching);
    expect(mixed?.keepLines).toBeDefined();
    // The spec's own object is left alone.
    expect(du?.maxLines).toBe(60);
  });

  test("a spec with no cap of its own gains none on a mixed chain", () => {
    const tsc = findFilterForCommand("tsc");
    expect(tsc?.name).toBe("tsc");
    expect(tsc?.maxLines).toBeUndefined();
    expect(findFilterForCommand("rm -rf dist && tsc")).toBe(tsc);
  });

  test("with the one cut switched off, the swap takes the floor's plain cap", () => {
    const saved = process.env.CLAUDIN_BASH_ONE_CUT;
    try {
      process.env.CLAUDIN_BASH_ONE_CUT = "0";
      expect(findFilterForCommand("du -h src; python3 report.py")).toMatchObject({ name: "du", maxLines: FLOOR_CAP_LINES });
      expect(findFilterForCommand("du -h src; python3 report.py")?.headLines).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.CLAUDIN_BASH_ONE_CUT;
      else process.env.CLAUDIN_BASH_ONE_CUT = saved;
    }
  });

  test("glue beside a spec's command keeps the spec", () => {
    const du = findFilterForCommand("du -h src");
    for (const chain of [
      "cd src && du -h .",
      "X=1; du -h src",
      "echo ---; du -h src",
      "test -d src && du -h src",
      "pwd; du -h src",
      "git branch --show-current && du -h src",
    ]) {
      expect(findFilterForCommand(chain)).toBe(du);
    }
    expect(findFilterForCommand("git status --porcelain && du -h src")).toBe(du);
    // Git beyond the branch name and the short status is not glue: another
    // program, so du keeps its stages under the floor's cap.
    expect(findFilterForCommand("git rev-parse HEAD")).toBeNull();
    const beside = findFilterForCommand("git rev-parse HEAD && du -h src");
    expect(beside).not.toBe(du);
    expect(beside).toMatchObject({ name: "du", maxLines: ONE_CUT_HEAD_LINES + ONE_CUT_TAIL_LINES });
  });

  test("pipes still bypass (cannot split safely)", () => {
    expect(findFilterForCommand("git push | head")).toBeNull();
  });

  test("background & still bypasses", () => {
    expect(findFilterForCommand("pwd & ls -la")).toBeNull();
  });

  test("subshell still bypasses", () => {
    expect(findFilterForCommand("echo $(date) && ls")).toBeNull();
  });

  test("control-flow still bypasses", () => {
    expect(findFilterForCommand("if [ -f x ]; then ls; fi")).toBeNull();
  });

  test("quoted operators do not split", () => {
    expect(findFilterForCommand("git push -o 'a && b'; pwd")?.name).toBe("git-push");
  });
});
