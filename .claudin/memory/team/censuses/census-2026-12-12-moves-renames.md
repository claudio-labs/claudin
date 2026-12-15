---
name: census-2026-12-12-moves-renames
description: "Census 06..12-12 of moves and renames: Rename 1 call in 6 months, 49 file moves, 33 code moves"
type: project
expires: 2027-03-12
---

**Why:** the evidence behind the Rename → Refactor tool ([[refactor-tool]], shipped in v1.2.6 on 2026-12-13). Window 2026-06-03 → 12-12,
32 project dirs (every `-tmp*` one left out), 3,242 transcripts, 172k tool calls deduplicated by tool_use id
(forks and compaction agents replay their parent's history: 8.9k–14k repeated ids). Two census agents, one for
file moves, one for renames and code moves; their scripts are not committed.

**How to apply:** compare the next census against these counters. Count both wire names (`Rename` before the
branch of 2026-12-12, `Refactor` after; released 2026-12-13). A move made the old way is still detectable with the same
heuristics: `git mv`/`mv` segments, Patch `*** Move to:`, and delete+create pairs within 60 calls.

**Counters:**
- **The Rename tool: 1 call in 6 months** (Sonnet 5, legendarr, 2026-08-18, apply mode, 4 sites, before it went
  deferred on 09-23). 337 ToolSearch calls: none selected it, none returned it, none asked for
  rename/refactor/symbol/identifier/codemod.
- **File moves: 49 project episodes** (2.8 per 10k calls), 47 scratch shuffles left out.
  - Method: `git mv` 24 (49%), plain `mv` 10 (20%), the reorg script 10 (20%, 1,071 files), recreate 3 (6%, all
    as a Patch with Add File + Delete File, mean 2.4k chars re-sent), Patch `*** Move to:` 2 (4%). `cp`+`rm`: 0.
  - **The premise "models recreate the file and delete the old one" barely holds:** 3 of 49, all via Patch.
  - `*** Move to:` in 5 of 3,853 Patch calls; 3 of those moved a file onto its own path.
  - The move itself is one call. The cost is the importers afterwards: single `git mv` 0.8 fix calls (1.8 files),
    bulk `git mv` 1.6 fix calls (5.4 files, a lower bound); 5 of 49 episodes hit a module-resolution error naming
    the moved module. Worst: ferrous-dns 12-04, 17 Rust files, `sed` over 62 files, `cargo check` E0432 and an
    `include_str!` one `../` short, green 13 calls later.
- **Symbol renames: ~40 real episodes** (60 detected, precision 8/13 and 11/15 by hand), ~150 calls, < 0.1% of
  calls. Made by Patch 30, Edit 20, script 12, `sed` 7, `replace_all` 1. 2.8 calls / 2.4 files / 6.5 sites each;
  5.5% of those calls errored. AST codemod tools (ast-grep, ts-morph, jscodeshift, comby): 0 uses.
- **Code moves between files: 33 episodes** (17 of 20 real by hand), 336k chars of code moved, **799k chars sent to
  move it (2.4×)**. 21 of 33 are the Aug–Sep barrel splits (bashSecurity, permissionSetup, toolResultSummarizer…).
  27 of 33 edited import lines within 20 calls. Removals by Patch 19, Write-overwrite 10, Edit 4, `sed` delete 2.
- **Read-state friction around them:** 452 of 577 Edit/Patch errors in the windows are read-state guards
  ("only read in part" 249, "not read yet" 177, "modified since read" 26).
- `sed -i`/`perl -pi`: 841 calls (46% in sandboxes), only 20 with an identifier pair. Python/node heredoc
  rewrites: 1,175 calls, 26 with identifier pairs — they work as a multi-hunk Edit, not as renames.
