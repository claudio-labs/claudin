// Found by the 12-01 review round (fix/census-2026-12-01, F3): the chain bypass was written for a
// segment whose OUTPUT the spec's cap would cut by the wrong budget (`du -sh
// src; ls; python3 …`). It also fires on setup segments that print nothing —
// `source`/`.`/`export`/`sleep`/`mkdir -p`/`rm -rf` — so the most common shape
// of a test or build run lost its spec on this branch. On main every one of
// these resolved to the spec of its last segment. The spec's stages stay and
// only its cap gives way to the floor's cut, as on any mixed chain.
import { describe, expect, test } from "bun:test";
import { useUserFilters } from "src/tools/shared/outputFilter/Bash/__testutils__/userFilters.js";
import { ONE_CUT_HEAD_LINES, ONE_CUT_TAIL_LINES, withFloorCap } from "src/tools/shared/outputFilter/Bash/floor.js";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";

useUserFilters();

describe("a silent setup segment does not cost the chain its spec", () => {
  const cases: Array<[string, string, string]> = [
    ["source .venv/bin/activate && pytest", "pytest", "pytest"],
    [". venv/bin/activate && pytest", "pytest", "pytest"],
    ["export CI=1 && bun test", "bun test", "bun-test"],
    ["sleep 2 && cargo test", "cargo test", "cargo-test"],
    ["mkdir -p out && cargo build", "cargo build", "cargo-build"],
    ["rm -rf dist && tsc", "tsc", "tsc"],
  ];
  for (const [command, alone, spec] of cases) {
    test(command, () => {
      const found = findFilterForCommand(command);
      expect(found?.name ?? null).toBe(spec);
      expect(found).toEqual(withFloorCap(findFilterForCommand(alone)!));
    });
  }

  test("pytest's own 100-line cap gives way to the floor's cut", () => {
    expect(findFilterForCommand("pytest")?.maxLines).toBe(100);
    expect(findFilterForCommand("source .venv/bin/activate && pytest")).toMatchObject({
      headLines: ONE_CUT_HEAD_LINES,
      tailLines: ONE_CUT_TAIL_LINES,
    });
  });
});
