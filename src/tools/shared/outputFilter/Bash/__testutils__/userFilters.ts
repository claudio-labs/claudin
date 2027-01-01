/**
 * Filters of the user's own (`bash-filters.json`), for the tests of what a
 * command resolves to and of what such a filter may do to its output.
 *
 * NOT a `.test` file — it exports helpers, it does not register tests.
 */
import { afterAll, beforeAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearUserFiltersCache, type UserFiltersFileSchema } from "src/tools/shared/outputFilter/Bash/userFilters.js";
import type { z } from "zod/v4";

type UserFilter = z.input<typeof UserFiltersFileSchema>["filters"][number];

/** One filter for each program, named for it: what a command resolves to, and no more. */
const PROGRAMS: readonly UserFilter[] = [
  { name: "bun-run", matchCommand: "^bun run\\b" },
  { name: "bun-test", matchCommand: "^bun test\\b" },
  { name: "cargo-build", matchCommand: "^cargo build\\b" },
  { name: "cargo-test", matchCommand: "^cargo test\\b" },
  { name: "docker-compose", matchCommand: "^docker compose\\b" },
  { name: "du", matchCommand: "^du\\b", stripLinesMatching: ["node_modules"], maxLines: 60, headLines: 30, tailLines: 30 },
  { name: "eslint", matchCommand: "^eslint\\b" },
  { name: "git-add", matchCommand: "^git\\s+add\\b" },
  { name: "git-fetch", matchCommand: "^git\\s+fetch\\b" },
  { name: "git-push", matchCommand: "^git\\s+push\\b" },
  { name: "go-test", matchCommand: "^go test\\b" },
  { name: "gradle", matchCommand: "^(?:\\./)?gradlew?\\b" },
  { name: "jest", matchCommand: "^jest\\b" },
  { name: "ls", matchCommand: "^ls\\b" },
  { name: "make", matchCommand: "^make\\b" },
  { name: "npm-install", matchCommand: "^npm install\\b" },
  { name: "npm-run", matchCommand: "^npm (?:run|test)\\b" },
  { name: "prettier", matchCommand: "^prettier\\b" },
  { name: "pytest", matchCommand: "^(?:python3? -m )?pytest\\b", maxLines: 100 },
  { name: "rake", matchCommand: "^rake\\b" },
  { name: "rspec", matchCommand: "^rspec\\b" },
  { name: "rubocop", matchCommand: "^rubocop\\b" },
  { name: "ruff-check", matchCommand: "^ruff check\\b" },
  { name: "ssh", matchCommand: "^ssh\\b" },
  { name: "tsc", matchCommand: "^tsc\\b" },
  { name: "vitest", matchCommand: "^vitest\\b" },
];

/** Runs the tests of the file, or of the `describe` it is called in, with these filters and no others. */
export function useUserFilters(filters: readonly UserFilter[] = PROGRAMS): void {
  const prior = process.env.CLAUDIN_CONFIG_DIR;
  let configDir = "";

  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), "user-filters-"));
    writeFileSync(join(configDir, "bash-filters.json"), JSON.stringify({ filters }));
    process.env.CLAUDIN_CONFIG_DIR = configDir;
    clearUserFiltersCache();
  });

  afterAll(() => {
    if (prior === undefined) delete process.env.CLAUDIN_CONFIG_DIR;
    else process.env.CLAUDIN_CONFIG_DIR = prior;
    clearUserFiltersCache();
    rmSync(configDir, { recursive: true, force: true });
  });
}
