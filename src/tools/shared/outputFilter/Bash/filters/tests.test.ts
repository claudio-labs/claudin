// tests family — the non-JS test runners (pytest / rspec / go test).
import { describe, expect, test } from "bun:test";
import {
  runFilterBody,
  assertReduction,
  findFilterForCommand,
  loadSample,
} from "src/tools/shared/outputFilter/Bash/filters/__testutils__/harness.js";

describe("phase 6.1.2 — pytest", () => {
  test("ROI: pytest-clean sample reduces ≥ 90%", () => {
    assertReduction("pytest", "pytest", "pytest-clean", 90);
  });

  test("safety: matchOutput does NOT fire when a test FAILED", () => {
    const raw = [
      "============== test session starts ==============",
      "platform linux -- Python 3.11",
      "FAILED tests/test_x.py::test_broken - AssertionError",
      "========== 1 failed, 4 passed in 0.12s ==========",
    ].join("\n");
    const body = runFilterBody("pytest", "pytest", raw);
    expect(body).toContain("FAILED");
    expect(body).not.toBe("✓ pytest: all tests passed");
  });

  test("match: pytest & python -m pytest ✓; --json-report rejects", () => {
    expect(findFilterForCommand("pytest")?.name).toBe("pytest");
    expect(findFilterForCommand("python -m pytest tests/")?.name).toBe("pytest");
    expect(findFilterForCommand("pytest --json-report")?.name).not.toBe("pytest");
  });
});

describe("phase 6.1.2 — rspec", () => {
  // Was 68% while the collapse dropped the summary. Since census 12-18 (plan
  // §8a) it keeps "2 examples, 0 failures", 23 bytes of a 93-byte sample.
  test("ROI: rspec sample reduces ≥ 48%", () => {
    assertReduction("rspec", "rspec", "rspec", 48);
  });

  test("safety: matchOutput does NOT fire when summary reports failures", () => {
    const raw = [
      "..F..",
      "Failures:",
      "  1) Foo does bar",
      "     Failure/Error: expect(x).to eq(y)",
      "5 examples, 1 failure",
    ].join("\n");
    const body = runFilterBody("rspec", "rspec", raw);
    expect(body).toContain("Failures:");
    expect(body).not.toBe("✓ rspec: all tests passed");
  });

  // census 12-18 (plan §8a): the summary group of the sentinel stays under it.
  test("the green collapse keeps '2 examples, 0 failures'", () => {
    const lines = runFilterBody("rspec", "rspec", loadSample("rspec")).split("\n");
    expect(lines).toEqual(["✓ rspec: all tests passed", "2 examples, 0 failures"]);
  });

  test("match: rspec & bundle exec rspec both register", () => {
    expect(findFilterForCommand("rspec")?.name).toBe("rspec");
    expect(findFilterForCommand("bundle exec rspec spec/")?.name).toBe("rspec");
  });
});

describe("phase 6.1.2 — goTest", () => {
  // Was 77% while the collapse dropped the summary. Since census 12-18 (plan
  // §8a) it keeps the `ok <pkg> <time>` line, 26 bytes of a 167-byte sample.
  test("ROI: go-test sample reduces ≥ 68%", () => {
    assertReduction("go-test", "go test ./...", "go-test", 68);
  });

  test("safety: matchOutput does NOT fire on FAIL / panic", () => {
    const raw = [
      "=== RUN   TestOne",
      "--- FAIL: TestOne (0.00s)",
      "    foo_test.go:10: expected 1 got 2",
      "FAIL",
      "ok  pkg/foo  0.02s",
    ].join("\n");
    const body = runFilterBody("go-test", "go test ./...", raw);
    expect(body).toContain("--- FAIL");
    expect(body).not.toBe("✓ go test: all tests passed");
  });

  test("match: go test ✓; go build ✗", () => {
    expect(findFilterForCommand("go test ./...")?.name).toBe("go-test");
    expect(findFilterForCommand("go build")?.name).not.toBe("go-test");
  });
});

// census 12-18 (plan §8a): the green collapse of a Bash pytest / go test run
// keeps the runner's summary line instead of the bare sentinel, the count the
// RunTests result carried before the check tools went off by default.
describe("census 12-18: the green pytest / go test collapse keeps the runner's summary line", () => {
  test("census 12-18 devtools: pytest-clean collapses but keeps '3 passed in 0.01s'", () => {
    const body = runFilterBody("pytest", "pytest", loadSample("pytest-clean"));
    expect(body).not.toContain("test_basic.py::test_one PASSED");
    expect(body).toMatch(/\b3 passed in 0\.01s\b/);
  });

  test("census 12-18 devtools: go-test collapses but keeps 'ok  example.com/m 0.001s'", () => {
    const body = runFilterBody("go-test", "go test ./...", loadSample("go-test"));
    expect(body).not.toContain("=== RUN");
    expect(body).toMatch(/^ok\s+example\.com\/m\s+0\.001s\b/m);
  });

  test("a go test run with a coverage line collapses, and keeps that line whole", () => {
    const coverage = "ok  \texample.com/m\t0.001s\tcoverage: 80.0% of statements";
    const raw = ["=== RUN   TestOne", "--- PASS: TestOne (0.00s)", "PASS", coverage].join("\n");
    const body = runFilterBody("go-test", "go test -cover ./...", raw);
    expect(body).toMatch(/^✓ go test\b/);
    expect(body).not.toContain("=== RUN");
    expect(body.split("\n")[1]).toBe(coverage);
  });

  describe("controls", () => {
    test("the green collapses still lead with their sentinels", () => {
      expect(runFilterBody("pytest", "pytest", loadSample("pytest-clean"))).toMatch(/^✓ pytest\b/);
      expect(runFilterBody("go-test", "go test ./...", loadSample("go-test"))).toMatch(/^✓ go test\b/);
    });

    test("a red pytest run with a count line is not collapsed", () => {
      const raw = [
        "============== test session starts ==============",
        "FAILED tests/test_x.py::test_broken - AssertionError",
        "========== 1 failed, 4 passed in 0.12s ==========",
      ].join("\n");
      const body = runFilterBody("pytest", "pytest", raw);
      expect(body).toContain("FAILED tests/test_x.py::test_broken");
      expect(body).toContain("1 failed, 4 passed in 0.12s");
    });

    test("a red go test run is not collapsed", () => {
      const raw = ["--- FAIL: TestOne (0.00s)", "    foo_test.go:10: expected 1 got 2", "FAIL", "FAIL\texample.com/m\t0.002s"].join(
        "\n",
      );
      const body = runFilterBody("go-test", "go test ./...", raw);
      expect(body).toContain("--- FAIL: TestOne");
      expect(body).not.toMatch(/^✓ go test/);
    });
  });
});
