---
name: census
description: Run the committed session censuses over a date window (requests, re-reads, Bash cuts, spend) and report what is new against the last census in team memory.
allowed-tools: Bash, Read, Grep
argument-hint: "<since YYYY-MM-DD> [--exclude=<session-prefix>]"
arguments: since
---

# /census — session census over a window

Measure how recorded sessions used tools since `$since`. The scripts are
committed; do not rebuild them in the scratchpad. Each one's header documents
its labels.

`$since` is one date, `YYYY-MM-DD`. Given a range `A..B`, pass `--since=A`, and
`--until=B` to the feature-usage census, the only one that takes it; a range
in `--since` is refused (2026-11-26: one sent as a date failed, and the
eight runs beside it in the response were skipped).

## Steps

1. **Exclude this session.** Its transcript grows while the census runs. Pass
   it to the three scripts that take it: `--exclude-session=<session id>` to the
   request census, `--exclude=<first 8 chars of the id>` to the re-read census,
   and `--exclude=<session id>` to the feature-usage census. Benches under
   `/tmp` are already left out.
2. **Run the five in one response**, each into the scratchpad. None of them
   writes to the tree.
   - `CLAUDIN_CONFIG_DIR=~/.claudin NODE_ENV=test bun --preload ./src/stubs/test-preload.ts scripts/bench/tokens/request-census.ts --since=$since --exclude-session=…`
     answers which requests could have shared an earlier response, by lever.
   - `bun scripts/bench/tokens/reread-census.ts --since=$since --exclude=…`
     answers which files were read again and why: auto or asked outline, Bash
     cut, duplicate, paging.
   - `CLAUDIN_CONFIG_DIR=~/.claudin NODE_ENV=test bun --preload ./src/stubs/test-preload.ts scripts/bench/tokens/cut-refetch-census.ts --since=$since --lane`
     answers whether the Bash filter's cuts cost re-runs, and which cut shapes
     the read lane would now pass.
   - `bun scripts/bench/tokens/session-census.ts --since=$since --project=<slug>`
     answers the spend, the cache drops and the tool errors. Each drop carries
     its gap and what its turn's `[Cache:]` line named; `unnamed` on a main
     thread is the one to look into. `no cache lines` is a transcript that
     writes none (headless `-p`, or `showCacheStats` off), not a finding.
   - `bun scripts/bench/tokens/feature-usage-census.ts --since=$since --exclude=… --project=<slug>`,
     answers how Grep and Read were shaped, the Grep globs with a `/` that came
     back empty, the WaitFor re-polls, and how much grep, read and edit work
     each main session did through Bash instead of Grep, Read and Edit/Patch.

   Both walk one project: run them once for each project on request-census's
   `projects:` line, with the matching directory under `~/.claudin/projects/`
   (`-home-…-<name>`). Without `--project` they walk only the cwd's, and the
   other projects' spend and calls are silently left out. A project with nothing
   in the window prints that on stderr and exits 0, in both scripts.

   For a question the five do not answer, dump the window's paired calls and
   query the file instead of writing a walk of your own:
   `bun scripts/bench/tokens/feature-usage-census.ts --since=$since --project=<a>,<b> --exclude=… --dump=<scratchpad>/calls.jsonl`
   writes one JSON row per call (project, session, sub, tool, input, text,
   isError, …) and prints only the count.
3. **Compare with the last census.** Find it with
   `Grep(pattern: "census-", path: ".claudin/memory/team/")` and read it before
   calling anything new. A number with no baseline is a measurement, not a
   change.
4. **Report** in this order, one line each with its denominator:
   - re-reads by cause;
   - mergeable requests;
   - Bash cuts and what followed them;
   - WaitFor re-polls and empty slash-glob Greps;
   - the Bash share of grep, read and edit, per session and in total;
   - tool errors;
   - cache.

   Then name candidate fixes with file:line. Leave undecided candidates out of
   team memory; they belong in the answer.

## Traps

- `request-census.ts` bounds sessions by file mtime, so a session active in the
  window counts whole. `reread-census.ts` bounds records by timestamp, so the
  two totals differ.
- The test preload points `CLAUDIN_CONFIG_DIR` at an empty directory unless the
  command sets it. The two scripts that run under it need the real one, or they
  find no transcripts and exit with an error.
- `feature-usage-census.ts` walks only the project of the cwd unless
  `--project` names another, and `--until` defaults to today.
  `session-census.ts` does the same with `--project`.
- Sub-agent transcripts carry no `toolUseResult`. The re-read census reads
  ranges off the `N→` line numbers. Any new counter must do the same, or it
  will count every follow-up Read as a duplicate.
- Pair `tool_use` with `tool_result` by id. A grep over the corpus overcounts
  about 3x (team memory `session-corpus-census-inflation`).
