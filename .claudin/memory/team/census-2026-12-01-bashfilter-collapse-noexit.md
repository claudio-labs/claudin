---
name: census-2026-12-01-bashfilter-collapse-noexit
description: Census 11-29..12-01 (5,859 paired uses, $392) — cache clean; tool errors 1.86% (0.84% before); the Bash floor's digit collapse hid data, the read lane refused reads over one segment, rewrite markers outweighed the tail, no-match exits counted as errors; all 14 findings fixed on fix/census-2026-12-01 (12-01), two review rounds after (12-01, 12-02), plus a break-probe count bug; 150 stale probes pre-existing
type: project
expires: 2027-01-31
---

Window 2026-11-29 13:45Z → 12-01 21:45Z, the census session c44bcdfc left out. 5,859 paired tool uses
(claudin 5,365), 4,448 API calls, $392.43 (claudin $378.75; GLM's $55 is notional, Z.ai plan is
flat). Main thread $247, Code agents $68, auto-mode classifier $32 (8%; 12% in 11-27..28).
Baseline: [[census-2026-11-28-subagent-resume-cache]].

**Counters:**
- Re-reads (2,718): main duplicates 20 of 1,174 (14 without the >1h-idle ones, 1.2%; 0.5% before),
  sub 6 of 1,544 (0.4%, same). Outline → body: auto 18 + 32 sub, asked 5 + 50 sub. After a Bash
  cut 3 + 10 (0 + 28). An auto outline was followed by a full read 27 of 52 times.
- Mergeable: core union main 14.2% (404 of 2,845; 15.5%), sub 10.2% (14.7%). M-edit is GLM's:
  14.9% of its calls against Opus 2.0%. `then` on Edit/Patch: main 88 of 517 (17.0%; 11.6%),
  sub 12 of 47.
- Bash: 136 of 1,760 claudin results filtered, ≈101.8K saved, 26.4K wrapper overhead. Caps 29
  (main 6, sub 23; 75 before), the lane kept 0, 5 recovered within 3 requests.
- WaitFor 52, 0 re-polls, 10 ended `notified`, 6 timeouts: one a broken `--jq` polled 49 times for
  25 min (WaitFor ignores exit codes), one a break-probe hung on a frozen-clock poll test, the rest
  real waits. Empty slash-glob Greps 1 of 20.
- Tool errors 109 of 5,859 (1.86%): classifier denials 16 (most on credential reads and mitm runs
  during the antigravity/Z.ai work), batch skips 14 (2 before), model's own exit≠0 39, conflicts 8,
  missing paths 7, network 7, read gates 3, edit mismatches 3, input validation 3, user 2.
- Cache: 8 drops, 1.85M re-written, all expected — 2 relief clips at ~730k, 1 idle 157 min, 5 cold
  SendMessage continuations of Haiku Explore agents 32–34 min after they ended. No warm
  continuation and no `floor rewrite` label in the window, so #375's fixes are still unobserved
  live. 1h TTL premium $19 against ≈$134 a 5m policy would have re-written.

**Verified findings (not fixed):**
- Digit-template collapse (`outputFilter/Bash/collapse.ts`, on in `index.ts`) folded data in 11
  results (~11.4K): 1112602b seq 3381–3384 hid OAuth-log timestamps as "(17 updates)" three times,
  and the model got them with `| tr '\n' ' '`.
- The read lane refused reads over one segment: `2>&1`, `| head -c`, `git branch`/`git status` as
  glue, `ls … | head`. 8 of 27 caps would have passed (~32K of re-fetch, 7 requests). `ls | head`
  is the `cmd | head -N` shape #252 rejected ([[bash-read-lane]]).
- Rewrite markers carry original + actual: 58 `| tail -N` results came out larger than the raw
  output (~12.1K), 41 of them a 28-char bun-test line. The net-size check skips rewrites.
- `commandSemantics.ts` lacks pgrep, printenv and which; the Git tool lacks `git grep` exit 1:
  5 errors, 2 sibling calls skipped.
- A missing `~/.claudin/memory/X` gets no hint toward `<repo>/.claudin/memory/X` (`missingPath.ts`
  skips paths outside the cwd and gitignored ones).
- A Write after a Bash `mv` hits the read gate, second census in a row; the refusal self-heals.

**Fixed on `fix/census-2026-12-01` (2026-12-01, plan `serialized-percolating-flamingo.md`).**
Widened to the corpus since 09-01 (102,464 calls) first: F1 242 folds (43% re-fetched), F2 98
refused reads (60%), F7 811 markers over the tail. 32 red tests on main, 23 controls; three probe
specs (`census1201Filter/ToolErrors/Agent.json`), every probe red. User picks: the digit collapse
leaves the floor (specs keep it); no `original=`, a marker only when smaller than the model's tail
(`exit=` and a format-changing rewrite always keep it, and so does a bare body larger than that
tail); Grep `files_without_match` in (ripgrep's
`-L` is `--follow`, so the long flag); WaitFor ends `failing` after 3 identical non-zero polls on a
command error, never on a refused connection, a missing file or jq iterating `null`.
- E1 splits git **queries** (grep, check-ignore, config --get: exit 1 is an answer) from
  **conditions** (merge-base --is-ancestor, diff --quiet: still stop the writes behind them).
- B1 follows a same-directory rename by mtime + ctime + bytes inside `refreshOwnWrites`;
  `changedFile.ts` drops a vanished key after each batch, so later is too late.
- Corpus replay after the fixes: F1 0 folds; F2 98 of 103 whole; F4 31 of 44 listings whole (bare
  `ls` names are not paths by design); F5 10 cuts left, at the slack; F7 marker bytes 361k → 70k.
- Live from a scratch cwd (`bin/claudin -p`): every finding but E2, B2 and F3–F6 (unit + replay).
  It found jq's own wording kept polling: `startswith() requires string inputs` was added, then
  taken out again by the first review round (it reads the same for a null and a wrong type), and
  `Cannot iterate over null` left the permanent list.
- **Two review rounds.** 12-01: a failed `then` check let the next command run (Bash now keeps the
  exit its verdict hid as `hiddenExit {code, answer}`), setup chains lost their spec (a mixed chain
  keeps it and swaps only its cap), the doubled-segment hint named a directory. 12-02: `ls -la /dev`
  rows lost their names to the new size class, a log line mid-output ended a WaitFor (a bash poll
  runs in file mode, so stderr is in stdout: the error now counts only on the first or last line),
  an empty `files_without_match` page claimed every file matched, a newline after `)` or an operator
  named the wrong command (the tokenizer leaves `__NEW_LINE_<salt>__` on the next word,
  `LEFTOVER_NEW_LINE_RE`), and a `git rm` of 300 reads looked in one directory 300 times. Probe specs
  `review1201{Filter,Gates,Misc}.json`, `review1202.json`, `review1202WaitFor.json`.
- **break-probe counted the first ` N fail` in the output**, so a red run whose failure excerpt
  quoted a bun-test fixture read as green (F7's probe "survived"). It now reads bun's summary line.
- **150 probes in 43 of 243 specs no longer match their `find` on main** (providerScreens 63,
  codexReasoningReplay 10, …): pre-existing, not touched here. A refactor that moves a guarded line
  leaves its probe refused, not red; to see which a branch broke, count each find on the base
  commit and on HEAD.

**Checks for the next census:** warm continuations (still none observed); the idle-gap clip named on
the `[Cache:]` line; re-fetch after a Bash cut (60% for the lane's refusals before); no-match exits
among errors; WaitFor `failing` — each should be a command error.
