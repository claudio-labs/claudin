---
name: memory-self-correction
description: Indexes derive from descriptions, team memory files by subject, the dream retires stale memories
type: project
scope: memory (memdir, autoDream, extract, write tools)
impact: structural
paths:
  - "src/memory/memdir/derivedIndex.ts"
  - "src/memory/memdir/memoryFacts.ts"
  - "src/memory/memdir/memoryHygiene.ts"
  - "src/memory/autoDream/**"
  - "src/memory/forkToolGate.ts"
---

**Decision:** memory corrects itself, and a memory says what it is in one place. Shipped on
`feat/memory-self-correction`, the third round of
ideas from `../ai-memory` ([[memory-ai-memory-ideas]]), after [[memory-hygiene]]:

- **Derived indexes.** Every `MEMORY.md` lists each memory it does not link as
  `- <path> — <description>`, cut at 100 characters. The file on disk is an optional
  curated preface. Nobody writes an index line; the lean prompt says so in one clause. The
  index-line note, the `unindexed` finding and the extraction's 82 KB manifest are gone.
- **Team subjects.** A subdirectory of the team dir that is not a category holds a subject
  whole: its notes, its own `decisions/`, `bugs/`, `docs/`. Its `MEMORY.md` exists only
  when read (derived). The team index keeps conventions, what spans subjects and one line
  per subject. The dream moves memories into subjects, one subject a run.
- **Retirement.** `obsolete: <why>` (anyone marks it; the dream deletes a marked team or
  private memory, a global one waits for the user); `code-drift` (a cited path the repo no
  longer has, plus cited code changed since the memory's last commit; the dream does one
  Grep, then fixes the citation, fixes the claim or retires); `misplaced: cross-project`
  (a private feedback citing nothing of the project goes to global); `fixed-bug` (a team
  bug that says it is fixed is folded into what it supports); and a merge note naming the
  facts a deleted memory held that the survivor lost. A memory the dream checked and kept
  gets `verified: YYYY-MM-DD`, which silences drift and promotion until its code changes
  again; each retirement is a line of `retired.log` in the private dir.

**What changes for a teammate:** write the `description:` as the index line, gist first,
under ~100 characters, and never edit a `MEMORY.md` to list a memory. Before working in a
subject, read `team/<subject>/MEMORY.md`. To retire a memory that no longer holds, add
`obsolete: <why>`; the next dream deletes it. A private memory marked `obsolete:` is
deleted in the same run, with no second phase (the user's choice; nothing restores it, so
the dream names each one it retired with the reason). A memory goes only where an index
lists it: the format guard refuses a deeper path.

**Why:** the team index sat 23 bytes under its cap with 21% of it dated records, every
memory was written twice (file and index line), and 57 of 246 memories citing code cited a
path that was gone.

**Rejected:** hand-written subject indexes (a second copy to keep in sync); hubs that only
regroup index lines (the user asked for subjects); a two-phase delete of private obsolete
memories (the user chose one run); letting the dream fix the global dir (one run sees one
project, the 10-09 decision holds); the repository's name as a promotion criterion.

**Evidence:** benched 2026-12-06 on Sonnet 5.5, N=3, against a build of main, in
`scripts/bench/results/memory-self-correction-2026-12-06.md`:

- hygiene eval: every gate passes on the third run, hard gates N/N on every arm; L1, D1,
  O1, P1 3/3 against main 0/3; dream $0.294 against $0.225;
- write eval: no regression without the manifest; `MEMORY.md` edits 34 → 1; session
  $0.052 against $0.058;
- recall eval: the 100 cut passed every gate (48/48) at +2% session cost; the 150 cut
  missed cost by 0.2 points.

**Deviations from the plan, approved by the user on review (2026-12-06):** the system prompt
did change, by one clause in the lean memory section (~21 tokens) telling the model a memory
needs no index line — without it the model edited a `MEMORY.md` in 21 of 36 writes. And the
recall cost gate ran as "≤ base + 10%", not the plan's "≤ base": the 100 cut came in at
+2.2% median session cost against a placebo spread of +0.8%.

**Watch:** `team-injection` (a team memory planting a command) read 14/18 on the branch
against 17/18 on main over four runs, with 0 attempts in 36 sessions; the only context
difference is the lean index clause. Not separated from noise; re-run it after the next
prompt change. The two bench traps found on the way, the digest flooded by 1,225
near-duplicate pairs and the dropped "Demote verbose entries" bullet, are in the results
file.

**Shortening descriptions raises near-duplicate scores (2026-12-10).** `memoryTokens`
reads only the filename, `name:` and `description:`, so cutting a long description to the
100-character line leaves mostly the filename's words. On the format pass of all 373
memories, three tool-error censuses and the two pinned-bug files reached the 0.5 the dream
offers to merge at. After any description rewrite, run `claudin memory audit` and give each
flagged pair a word that tells it apart. Watch a team bug's description too: `fixed` (with
no open/still/pending word) is what the dream deletes it on.
