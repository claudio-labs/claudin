import { describe, expect, test } from "bun:test";
import {
  ERROR_WINDOW_AFTER,
  ERROR_WINDOW_BEFORE,
  errorWindowMask,
  findErrorIndices,
} from "src/tools/shared/outputFilter/Bash/cutShape.js";

const lines = (count: number, at: Record<number, string> = {}): string[] =>
  Array.from({ length: count }, (_, i) => at[i] ?? `step ${i} ok`);

describe("findErrorIndices", () => {
  test("finds the strict and the loose markers, and nothing in ordinary prose", () => {
    const log = lines(10, { 2: "Exit code: 2", 5: "error[E0308]: mismatched types", 7: "no errors found" });
    expect(findErrorIndices(log)).toEqual([2, 5]);
  });

  test("keeps only the first and the last of many", () => {
    const log = lines(10, { 1: "FAIL a", 4: "FAIL b", 8: "FAIL c" });
    expect(findErrorIndices(log)).toEqual([1, 8]);
  });

  test("finds what the shell says itself, in bash's words and in zsh's", () => {
    for (const said of [
      "/bin/bash: line 1: protoc: command not found",
      "/bin/bash: line 1: 63354 Segmentation fault: 11  ./a.out",
      "(eval):1: command not found: protoc",
      "(eval):1: bad substitution",
    ]) {
      expect(findErrorIndices(lines(10, { 4: said }))).toEqual([4]);
    }
    expect(findErrorIndices(lines(10, { 4: "hash: 9f2c", 6: "refresh: 12 items" }))).toEqual([]);
  });

  test("finds an exception named by its class", () => {
    for (const said of [
      "ValueError: boom",
      "json.decoder.JSONDecodeError: Expecting value",
      "Uncaught TypeError: x is not a function",
      "Caused by: java.io.IOException: gone",
    ]) {
      expect(findErrorIndices(lines(10, { 4: said }))).toEqual([4]);
    }
    expect(findErrorIndices(lines(10, { 4: "class ValueError(Exception)", 6: "handled 3 ValueErrors" }))).toEqual([]);
  });
});

describe("errorWindowMask", () => {
  test("marks the window around each error, clipped to the output", () => {
    const log = lines(100, { 50: "error: x is not a function" });
    const mask = errorWindowMask(log);
    expect(mask.filter(Boolean)).toHaveLength(ERROR_WINDOW_BEFORE + 1 + ERROR_WINDOW_AFTER);
    expect(mask[50 - ERROR_WINDOW_BEFORE]).toBe(true);
    expect(mask[50 - ERROR_WINDOW_BEFORE - 1]).toBe(false);
    expect(mask[50 + ERROR_WINDOW_AFTER]).toBe(true);
    expect(mask[50 + ERROR_WINDOW_AFTER + 1]).toBe(false);
    expect(errorWindowMask(lines(3, { 0: "FATAL boom" })).every(Boolean)).toBe(true);
  });

  test("a clean log marks nothing", () => {
    expect(errorWindowMask(lines(50)).some(Boolean)).toBe(false);
  });
});
