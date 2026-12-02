// Found by the 12-01 review round (fix/census-2026-12-01, F3): the chain bypass was written for a
// segment whose OUTPUT the spec's cap would cut by the wrong budget (`du -sh
// src; ls; python3 …`). It also fires on setup segments that print nothing —
// `source`/`.`/`export`/`sleep`/`mkdir -p`/`rm -rf` — so the most common shape
// of a test or build run lost its spec on this branch. On main every one of
// these resolved to the spec of its last segment.
import { describe, expect, test } from "bun:test";
import { findFilterForCommand } from "src/tools/shared/outputFilter/Bash/registry.js";

describe("a silent setup segment does not cost the chain its spec", () => {
  const cases: Array<[string, string]> = [
    ["source .venv/bin/activate && pytest", "pytest"],
    [". venv/bin/activate && pytest", "pytest"],
    ["export CI=1 && bun test", "bun-test"],
    ["sleep 2 && cargo test", "cargo-test"],
    ["mkdir -p out && cargo build", "cargo-build"],
    ["rm -rf dist && tsc", "tsc"],
  ];
  for (const [command, spec] of cases) {
    test(command, () => {
      expect(findFilterForCommand(command)?.name ?? null).toBe(spec);
    });
  }
});
