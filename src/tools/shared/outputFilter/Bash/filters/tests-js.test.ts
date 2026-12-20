// tests-js family — the JS/TS test runners (jest / vitest / bun test /
// mocha / playwright).
import { describe, expect, test } from "bun:test";
import {
  runFilterBody,
  assertReduction,
  findFilterForCommand,
  loadSample,
} from "src/tools/shared/outputFilter/Bash/filters/__testutils__/harness.js";

// ---------------------------------------------------------------------------
// Phase 6.2 — JS/TS toolchain (jest, vitest, bun test, mocha, playwright)
// ---------------------------------------------------------------------------

describe("phase 6.2 — jest", () => {
  test("ROI: jest-clean ≥90% reduction (collapse to sentinel)", () => {
    assertReduction("jest", "jest", "jest-clean", 90);
  });
  test("match: jest, npx jest, yarn jest, pnpm jest", () => {
    expect(findFilterForCommand("jest")?.name).toBe("jest");
    expect(findFilterForCommand("npx jest")?.name).toBe("jest");
    expect(findFilterForCommand("yarn jest")?.name).toBe("jest");
    expect(findFilterForCommand("pnpm jest")?.name).toBe("jest");
  });
  test("reject: --watch / --listTests passthrough", () => {
    expect(findFilterForCommand("jest --watch")).toBeNull();
    expect(findFilterForCommand("jest --listTests")).toBeNull();
  });
  test("safety: failure run is not collapsed", () => {
    const failed = "PASS  src/foo.test.ts\nFAIL  src/bar.test.ts\nTests:       1 failed, 2 passed, 3 total";
    expect(runFilterBody("jest", "jest", failed)).toContain("FAIL");
  });
});

describe("phase 6.2 — vitest", () => {
  test("ROI: vitest-clean ≥90% reduction", () => {
    assertReduction("vitest", "vitest", "vitest-clean", 90);
  });
  test("match: vitest, npx vitest", () => {
    expect(findFilterForCommand("vitest")?.name).toBe("vitest");
    expect(findFilterForCommand("npx vitest")?.name).toBe("vitest");
  });
  test("reject: --ui / --watch passthrough", () => {
    expect(findFilterForCommand("vitest --ui")).toBeNull();
    expect(findFilterForCommand("vitest --watch")).toBeNull();
  });
});

describe("phase 6.2 — bun test", () => {
  test("ROI: bun-test-clean ≥90% reduction", () => {
    assertReduction("bun-test", "bun test", "bun-test-clean", 90);
  });
  test("match: bun test", () => {
    expect(findFilterForCommand("bun test")?.name).toBe("bun-test");
    expect(findFilterForCommand("bun test src/foo.test.ts")?.name).toBe("bun-test");
  });
  test("reject: --watch passthrough", () => {
    expect(findFilterForCommand("bun test --watch")).toBeNull();
  });
  test("safety: failure run is not collapsed", () => {
    const failed = "src/foo.test.ts:\n✓ a\n✗ b\n 1 pass\n 1 fail";
    expect(runFilterBody("bun-test", "bun test", failed)).toContain("fail");
  });
});

// census 12-18 (plan §8a): with RunTests off by default the green collapse is
// what a Bash `bun test` run returns, and `pipeline.ts` replaces the whole body
// with the rule's message, dropping the runner's own count. RunTests said
// "23 passed (23 total)"; the collapse should still say how many ran.
describe("census 12-18: the green bun test collapse keeps the runner's count line", () => {
  test("census 12-18 devtools: bun-test-clean collapses to the sentinel plus ' 28 pass' / 'Ran 28 tests across 6 files'", () => {
    const body = runFilterBody("bun-test", "bun test", loadSample("bun-test-clean"));
    // Still collapsed: no per-test line survives.
    expect(body).not.toContain("useAuth > returns user when logged in");
    expect(body).toMatch(/\b28 pass\b|\bRan 28 tests across 6 files\b/);
  });

  test("census 12-18 devtools: the short bun-test capture keeps ' 3 pass' / 'Ran 3 tests across 1 file'", () => {
    const body = runFilterBody("bun-test", "bun test", loadSample("bun-test"));
    expect(body).not.toContain("bun test v1.3.11");
    expect(body).toMatch(/\b3 pass\b|\bRan 3 tests across 1 file\b/);
  });

  describe("controls", () => {
    test("the green collapse still leads with the bun test sentinel", () => {
      const body = runFilterBody("bun-test", "bun test", loadSample("bun-test-clean"));
      expect(body).toMatch(/^✓ bun test\b/);
    });

    test("a red run with count lines is not collapsed", () => {
      const red = [
        "src/auth.test.ts:",
        "✓ useAuth > handles login flow [5.67ms]",
        "✗ useAuth > handles logout flow [1.89ms]",
        "",
        " 27 pass",
        " 1 fail",
        "Ran 28 tests across 6 files. [89.45ms]",
      ].join("\n");
      const body = runFilterBody("bun-test", "bun test", red);
      expect(body).toContain("✗ useAuth > handles logout flow");
      expect(body).toContain(" 1 fail");
      expect(body).not.toContain("all tests passed");
    });
  });
});

// The same for the other JS runners: each sentinel names its summary group,
// and the collapse keeps it on the line under the sentinel. The counts are the
// fixtures' own summary lines.
describe("census 12-18: the green jest / vitest / mocha / playwright collapse keeps the runner's summary", () => {
  test.each([
    ["jest", "jest", "jest-clean", "42 passed, 42 total"],
    ["vitest", "vitest", "vitest-clean", "32 passed (32)"],
    ["mocha", "mocha", "mocha-clean", "32 passing (456ms)"],
    ["playwright", "playwright test", "playwright-clean", "24 passed (18.7s)"],
  ])("%s", (filter, command, sample, summary) => {
    const lines = runFilterBody(filter, command, loadSample(sample)).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith("✓ ");
    expect(lines[1]).toBe(summary);
  });
});

describe("phase 6.2 — mocha", () => {
  test("ROI: mocha-clean ≥80% reduction", () => {
    assertReduction("mocha", "mocha", "mocha-clean", 80);
  });
  test("match: mocha, npx mocha", () => {
    expect(findFilterForCommand("mocha")?.name).toBe("mocha");
    expect(findFilterForCommand("npx mocha")?.name).toBe("mocha");
  });
  test("reject: --reporter=json passthrough", () => {
    expect(findFilterForCommand("mocha --reporter=json")).toBeNull();
  });
});

describe("phase 6.2 — playwright", () => {
  test("ROI: playwright-clean ≥80% reduction", () => {
    assertReduction("playwright", "playwright test", "playwright-clean", 80);
  });
  test("match: playwright test, npx playwright test", () => {
    expect(findFilterForCommand("playwright test")?.name).toBe("playwright");
    expect(findFilterForCommand("npx playwright test")?.name).toBe("playwright");
  });
  test("reject: --ui / --debug passthrough", () => {
    expect(findFilterForCommand("playwright test --ui")).toBeNull();
    expect(findFilterForCommand("playwright test --debug")).toBeNull();
  });
  test("non-test playwright subcommands do not match", () => {
    expect(findFilterForCommand("playwright codegen")).toBeNull();
    expect(findFilterForCommand("playwright install")).toBeNull();
  });
});
