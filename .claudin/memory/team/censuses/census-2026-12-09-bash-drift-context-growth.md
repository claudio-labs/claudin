---
name: census-2026-12-09-bash-drift-context-growth
description: "Census 12-02..09: context p50 +25%, ~24% of main edits via Bash (2 sessions), errors 1.27%"
type: project
expires: 2027-02-09
verified: 2026-12-30
---

**Why:** Window 2026-12-02 → 12-09, census session 75d23e1a left out. 8 projects (claudin, ferrous-dns, two
claudin worktrees, infra-home-lab, projeto0, projects), 9,022 paired tool uses. Spend ≈$654 (claudin
$368.74, ferrous-dns $260.78, the rest $25). Baseline: [[census-2026-12-01-bashfilter-collapse-noexit]].

**How to apply:** Checks for the next census: the Bash share of edits per session (is the two-session drift
recurring?), context p50/p90 against this window, `unnamed` drops on a main thread, Read misses
under `.claudin/memory/` that still get no hint.

**Counters:**
- Spend by source (whole sessions): main thread $522, Code agents $155, auto-mode classifier $97
  (12.1%; 8% on 12-01, 12% on 11-27..28; ferrous-dns 16.4%, ≈$0.043 per classifier call).
- Context per call: claudin p50 232k / p90 597k, ferrous-dns p50 219k / p90 573k (11-26: 180k / 492k;
  11-28: 172k / 510k). Cache reads are 61% of spend. 7 relief clips at ~730k, 1 compaction.
- Re-reads (4,096 reads): main duplicates 26 of 2,088 without the >1h-idle ones (1.2%, same), sub 9
  of 2,008 (0.45%, same). Outline → body: auto 76, asked 62. After a Bash cut: 15. Auto outline
  followed by a full read 29 of 75 (39%; 52% before). Read of a path right after editing it: 102.
- Mergeable: core union main 8.8% (403 of 4,556; 14.2% before), sub 9.6% (10.2%). `then` on
  Edit/Patch, main: 76 of 612 (12.4%; 17.0%).
- Bash caps 63 (main 15, sub 48), the lane kept 0, 10 recovered within 3 requests. Most were
  `cd X; diff …; cat …` investigations by ferrous-dns sub-agents, outside the lane grammar.
- WaitFor 106: match 97, notified 5, timeout 3 (none with the line present), `failing` 0. The 3
  re-polls were re-issues after a `notified` wake. Empty slash-glob Greps 2 of 63.
- Tool errors 115 of 9,022 (1.27%). No no-match exit counted as an error. The clipped-placeholder
  guard refused 2 writes (Patch, Write) instead of writing the placeholder.
- Cache: 11 drops, 2.89M re-written. 7 relief clips and 3 idle gaps over 1h, each named on the
  `[Cache:]` line (the idle-gap clip shows up live, a 12-01 check). One drop is unexplained:
  3c4bf0bf 12-09T01:35, 17.6 min after the last call on a 1h-TTL prefix, read 0, 183k re-written,
  nothing named on the line.

**Tool shape:**
- Bash's share of each job (10-31 in brackets), all threads, from the ad-hoc walk over `--dump`:
  grep 543 of 1,881 = 29% (29%), file read 408 of 2,388 = 17% (15%), find/ls 86 of 176 = 49% (64%),
  edits ≈324 `sed -i` + python heredoc writes against 916 Edit/Patch/Write = 26% (10%). The
  script's `all main` row (below) counts main threads only, so its denominators are smaller.
- The edit drift is two sessions: ee02c51e (ferrous-dns, 846 min) and 81712bc3 (claudin) hold 281
  of the 324. Without them it is ~6%. In ee02c51e Grep went unused for 5.5 h after a 16K
  auto-pivot to symbols at 15:54. Other long sessions (77454ac9, 7a6667d0) stayed at 1–14%.
- Python edits: 253, of which 47 cut a region between two `s.index()` anchors, a shape Edit and
  Patch can only express by quoting the old text.
- Grep: 1,338 calls, content 91%, files_with_matches 5%, count 4%, explicit `symbols` 0, auto-pivot
  21. Only 24 of the 543 Bash greps were a single uncompounded command.
- Read: range 53%, default full 36%, explicit full 7.5%, outline 3.4%, symbol 0.4%.
- Patch 304 calls (42% multi-file, 2 errors), Edit 341 (1 error), Write 271 (3 errors). Rename 0
  and LSP 0. One identifier rename (`client_row_mapper` → `client_sql`, 6 files) went through
  `sed -i`, twice, because the first run was in the wrong cwd.

**Verified findings (not fixed):**
- 7 of the 8 Read "File does not exist" errors were memory files read from a memory subdir they
  are not in: ferrous-dns asked for a `private/` subdir under its memory dir that does not exist,
  for files kept at the memory dir's top (4) or in the home one (1). None got a "Did you mean":
  `sameTailUnderSiblingRoot` (in `main`'s `missingPath.ts`) swaps the root but keeps the tail, and
  the `rg --files` listing does not see the gitignored memory dir. This is the third such shape
  after 12-01's E3.
- An explicit `view: 'outline'` on a 154k-token JSON (no outline language) returned the generic
  token-cap refusal rather than the head/tail preview a vanilla Read gives such a file.
- Bash returned a bare `Exit code 1` for `true` while the tmpfs was full:
  [[bash-silent-exit-1-when-tmp-full]].

**Fixed on `fix/census-2026-12-09` (2026-12-09, plan `sequential-churning-cherny.md`).** The
user picked these four. Every finding was reproduced red on main first (23 tests, controls green).
The break-probe spec `census1209.json` has 65 probes after two review rounds: 61 red, 4 green
controls, one per area.
- **F1:** a missing path under a memory dir now looks for the same name anywhere under the memory
  dirs: the project's, the canonical git root's (a worktree's memory is the main checkout's), the
  home one. This is `sameNameInMemory`, step 3b of `missingPath.ts`, after every guess that looks
  where the path points (2, 2b, 3) and before the `rg` listing (4); a path outside every memory dir
  leaves it at once. The walk goes one level at a time, each directory once by realpath, 4 levels
  and ≤5,000 entries, no time budget. `MEMORY.md` is never guessed. Evidence it pays: since 09-01,
  7 of 10 hints were followed within 3 calls, and 124 of 136 unhinted misses were followed by a
  search. Known, not fixed: a project memory dir symlinked to the home one names a file twice, and
  a dangling symlink is offered as a guess.
- **F2:** `view: 'outline'` on a file with no outline language gets the vanilla head+tail preview,
  and its reminder names `view='outline'`. A small file returns whole with a note. After 95 vanilla
  previews only 3 asked `view: 'full'`. Rejected by the user: a JSON outline language (top-level
  keys), because it would also turn the 29 vanilla `.json` previews since 09-01 into outlines.
- **A:** `feature-usage-census.ts` prints `== Bash share per session ==` (main sessions ≥100 calls,
  plus totals; `--json` key `bashShare`). An edit is a write to a path with a directory outside
  /tmp, the Write tool's job: an in-place sed/perl or a tee at the head of a segment, a `>`
  redirect (a log written into the repo included), or a python write target, read with quoted
  text and heredoc bodies as data. **The share is an approximation**: globbed, bare or `~/`
  targets, shell variables, `find -exec sed -i`, `cp`, `mv` and `git apply` are not seen. Over this
  window: ee02c51e grep 85% / edit 55%, 81712bc3 43% / 46%, all main edits 24% of 1,109. The
  ad-hoc 26% / 22% of the first report counted every thread with a looser classifier; the script
  counts main threads. It now strips every leading `cd` (`;` and quoted dirs too), so **head-table
  rows before 12-09 are not comparable on `cd`**: the raw `cd` row (287 commands, 1,041K) went to
  grep, sed, git show, cat and the other real heads, and their `compound` counts moved with them.
  A before/after run of the script over this window differed only in those rows and the new
  section.
- **B:** `session-census.ts` ends each drop line with `gap Nm  <reason>`. The reason is what the
  drop's own turn's `[Cache:]` line named, verbatim, or `unnamed`, or `sub-agent`, or `no cache
  lines` for a transcript with none (headless `-p` and `showCacheStats` off write none). A turn
  opens where the user records' `promptId` changes or at a typed `/command` (a known skill keeps
  the previous id); an aborted turn writes no line. Over this window only 3c4bf0bf (17.6 min,
  read 0) is `unnamed`. A before/after run over ferrous-dns differed only in the drop-line
  suffixes.
- **Left out on purpose:** the `/tmp`-full Bash message, an anchor-range Edit and context levers.
  `request-census.ts` and `cut-refetch-census.ts` keep their own `cd X &&`-only regex.

**Review rounds (12-09: conventions, bugs, plan and numbers, twice).** The first found six bugs
that a green suite and the first 28 probes missed. All were fixed with red tests first:
- the memory walk (`readdir({recursive})`) ran forever on two symlink loops, and one loop threw ELOOP;
- run from `$HOME`, the two memory roots were one dir, searched twice;
- the memory step pre-empted the same-directory guesses;
- a ranged `view:'outline'` claimed the whole file;
- `bashJob` misread heredoc writes and a grep for the text `sed -i`;
- an aborted turn's drop took the next turn's line.

The second found four more, fixed the same way: the bashJob fix split segments inside a quoted
sed script (a regression) and read a `>` in a commit message as a write; a typed skill kept the
aborted turn's promptId; a worktree session's memory lives under the canonical root. The test
gaps both rounds named are pinned.
