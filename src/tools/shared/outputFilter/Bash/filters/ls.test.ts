// ls family — the long listing (`ls -la`).
import { describe, expect, test } from "bun:test";
import {
  loadSample,
  runFilterBody,
  assertReduction,
  findFilterForCommand,
} from "src/tools/shared/outputFilter/Bash/filters/__testutils__/harness.js";

describe("phase 6.1.2 — lsLa", () => {
  test("ROI: ls-la sample reduces ≥ 76%", () => {
    assertReduction("ls-la", "ls -la", "ls-la", 76);
  });

  test("safety: the 'total N' header is preserved", () => {
    const raw = loadSample("ls-la");
    const body = runFilterBody("ls-la", "ls -la", raw);
    expect(body).toMatch(/^total\s+\d+/m);
  });

  // The row pattern is the one the floor's path spare reads (`floor.ts`), so it
  // takes the rows `ls -lah` prints too: `-h` sizes and an SELinux `.` mark.
  test("rows with -h sizes and a context mark collapse too", () => {
    const raw = [
      "total 1.2M",
      "drwxr-xr-x. 2 dev dev 4.0K May  5 14:20 src",
      "-rw-r--r--@ 1 dev dev 1.2M May  5 14:20 bundle.js",
      "-rw-r--r--  1 dev dev  512 May  5 14:20 a.ts",
      "drwxr-xr-x@  11 root   wheel   352B Mar 20  2026 lib",
    ].join("\n");
    const body = runFilterBody("ls-la", "ls -lah", raw);
    expect(body).toBe(["total 1.2M", "[d] src", "[-] bundle.js", "[-] a.ts", "[d] lib"].join("\n"));
  });

  test("match: ls -la ✓, ls -al ✓; plain ls ✗", () => {
    expect(findFilterForCommand("ls -la")?.name).toBe("ls-la");
    expect(findFilterForCommand("ls -al")?.name).toBe("ls-la");
    expect(findFilterForCommand("ls")?.name).not.toBe("ls-la");
  });
});
