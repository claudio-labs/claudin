import { describe, expect, test } from "bun:test";
import { applyBashFilterToStdout, planBashFilter } from "src/tools/shared/outputFilter/Bash/index.js";
import { dropNoise } from "src/tools/shared/outputFilter/Bash/noise.js";

/** `git worktree add` over a big tree, as the census recorded it: one line, a draw per percent. */
const CHECKOUT = `${Array.from({ length: 100 }, (_, i) => `Updating files: ${String(i + 1).padStart(3)}% (${(i + 1) * 226}/22600)`).join("\r")}\rUpdating files: 100% (22600/22600), done.`;

const run = (command: string, stdout: string, isError = false, callerBudgets = false): string =>
  applyBashFilterToStdout(stdout, isError, planBashFilter(command, { allowRewrite: false, callerBudgets }));

describe("a line redrawn with \\r", () => {
  test("keeps the last of the draws that differ only in their numbers", () => {
    expect(dropNoise(`Preparing worktree\n${CHECKOUT}\nHEAD is now at a7e313de\n`)).toBe(
      "Preparing worktree\nUpdating files: 100% (22600/22600), done.\nHEAD is now at a7e313de\n",
    );
  });

  test("drops the blank draws that clear the line", () => {
    expect(dropNoise("Rebasing (1/2)\rRebasing (2/2)\r\r          \rSuccessfully rebased.")).toBe(
      "Rebasing (2/2)\rSuccessfully rebased.",
    );
  });

  test("keeps an error printed between two draws, which a terminal would lose", () => {
    const line = "Updating files:  45% (9/20)\rerror: unable to write file src/a.ts\rUpdating files:  46% (10/20)";
    expect(dropNoise(line)).toBe(line);
  });

  test("keeps every draw that reads as an error, however alike they are", () => {
    const line = "test 1 FAILED\rtest 2 FAILED\r(eval):1: command not found: a\r(eval):2: command not found: a\rdone";
    expect(dropNoise(line)).toBe(line);
  });

  test("keeps draws that say different things", () => {
    expect(dropNoise("resolving\rfetching\rlinking")).toBe("resolving\rfetching\rlinking");
  });

  test("leaves CRLF line ends alone", () => {
    expect(dropNoise("one\r\n\r\ntwo\r\n")).toBe("one\r\n\r\ntwo\r\n");
    expect(dropNoise("get 1%\rget 2%\r\n")).toBe("get 2%\r\n");
  });
});

describe("where the noise is dropped", () => {
  test("a successful result, with no marker for it", () => {
    expect(run("make fetch", `${CHECKOUT}\nok\n`)).toBe("Updating files: 100% (22600/22600), done.\nok\n");
  });

  test("a Git result too, whose caller budgets what comes back", () => {
    expect(run("git worktree add ../x", `${CHECKOUT}\n`, false, true)).toBe("Updating files: 100% (22600/22600), done.\n");
  });

  test("not a failing one: its output is all the model has to go by", () => {
    expect(run("git worktree add ../x", `${CHECKOUT}\n`, true)).toBe(`${CHECKOUT}\n`);
  });

  test("not a file the model asked to read", () => {
    expect(run("cat fetch.log", `${CHECKOUT}\n`)).toBe(`<bash-output-read>${CHECKOUT}\n</bash-output-read>`);
  });
});
