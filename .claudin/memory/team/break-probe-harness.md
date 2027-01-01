---
name: break-probe-harness
description: break-probe.ts runs break-and-restore over a JSON spec; a probe turning nothing red is the finding
type: reference
---

Break-and-restore is how a new test proves it guards something. The method lives
in `docs/tech/testing/reference.md` ("Break-and-restore, run as a batch"), moved
there from `.claudin/rules/testing.md` when that rule was split on 2026-12-19; it
was `agent-safety.md` §4 until that rule was deleted on 2026-09-24. The tool:

```
bun run scripts/migrations/break-probe.ts scripts/migrations/probes/<spec>.json
```

For each probe it mutates ONE exact string in a production file, runs the named
suites, records which tests went red, and restores. **A probe that turns nothing
red is the finding** — the line it mutated is not guarded, and the test claiming
to cover it passes for some other reason. The run itself fails when that happens.

Spec shape (`test` may be a list; `source` may be overridden per probe):

```json
{ "test": ["path/a.test.ts"], "source": "src/x.ts",
  "probes": [{ "name": "...", "comment": "...", "find": "...", "replace": "..." }] }
```

43 specs are committed under `scripts/migrations/probes/` (2026-09-24). They are the evidence
for the suites they name and stay re-runnable after later refactors, so add one
rather than doing a throwaway manual pass.

**Two safeguards it gives you for free**, both of which have produced green
tests that guarded nothing in this repo: `find` must match **exactly once** or
the probe is refused (no silently mutating a same-looking line elsewhere), and
the original text is held in memory and written back in a `finally`, with a
byte-identical re-verification at the end (no dirty tree on a crash).

**It catches the fail-open trap that hand review misses.** On #227 the
`companion_intro` probe reported *"NOTHING WENT RED"*: without an adopted
companion `getCompanion()` returns undefined, so the producer returned `[]` with
the gate deleted too — the test certified nothing. Fix: **seed the precondition**
(`saveGlobalConfig` an actual companion) so an empty result can only come from
the gate, and **add a control arm** asserting the main thread still gets it. See
[[attachment-producers-leak-parent-state]].

Related: [[characterization-net-before-deletion]],
[[tier3-file-split-roadmap]] — a break-probe pass also surfaces
genuinely **unreachable** lines, which are a documentation job, not a test defect
(the 09-20 examples are in [[tier3-file-split-history]]).

**Trap (2026-10-10):** a `replace` that leaves a syntax error (deleting the `if` before an `else`) can hang `bun test` instead of failing it: the run sat 20 min until the child was killed by hand. Keep every replacement parseable (`if (x) void 0`, not an empty line). Since 2026-12-19 a probe run past ten times the baseline's wall time (at least a minute) is killed and counted red (`killed: bun test ran past …`), and `replace` is written literally — before, `$&` or `$'` in it acted as a pattern, and one pasted the rest of the file into the mutation and hung a suite for 44 min.
The same hang comes from a test whose fake clock never moves (2026-11-30, `zaiOAuth.test.ts`): with
`now: () => 0` and a no-op `sleep`, a probe that removes a poll loop's exit loops forever, and the spec
sat 30 min on its third probe. Give fake sleeps a clock they advance, so a missed exit ends at the
deadline and goes red.

**Trap (2026-12-12): a mutation can allocate without end.** Deleting PowerShellTool's interrupt guard
(`… && !interruptBackgroundingStarted`) makes the progress loop wake itself every turn, and the suite
reached 41 GB until systemd-oomd killed the terminal tab three times, leaving `if (false)` in the
source each time. break-probe now kills a suite past 8 GB RSS and counts it red (`killed: …`); after
any OOM, `git diff` the probed source before running anything else.

**Fixture traps that make a shell test guard nothing (2026-09-24, RunTests' wrapper).** A bash
syntax error quotes the command line back, so a sentinel written literally in the command
"survives" the very failure the test is about — build it with `printf '%s'`. And the persistent
shell records its cwd (`pwd -P >| file`, joined with `&&`) only after a command that exits 0, so a
`preventCwdChanges` test must run a succeeding command.

**Stale specs on main (2026-11-24).** Re-running the 11 specs that read the Codex catalog,
effort and context files found 5 probes refused, all already stale on `main`:
- `codexReasoningReplay` "KEEP: the render rebuilds a call without its backend id" (`normalize.ts`)
- `haiku55` "max output: haiku 5.5 falls to 32K"
- `sonnet55` "max output…" and "block binding…"
- `inheritedBugs20261023` "P5…", whose `find` matches twice in `openaiContextWindows.ts`

A refused probe prints `?` and the spec never reaches its "every probe met its
expectation" line, so read the tail of each run rather than its exit status. Repoint one by
copying the current line, the way `feat/codex-gpt-6-models` did for the five it moved.

**Stale count across all specs (2026-11-27).** A scratch checker walked every spec and counted each
`find` in its source:
- On `main` (b18319e1), **132 probes no longer match exactly once**, spread over the older specs.
- The `feat/mcp-2026-07-28` branch made 13 more stale by moving the code they targeted.
- Diffing the checker's output on `main` against HEAD isolates the probes a branch broke. Repoint those
  before running its specs, and leave the pre-existing ones alone unless that spec is the job.
- The checker is about 20 lines: for each probe, `text.split(probe.find).length - 1` against
  `probe.source ?? spec.source`.
- 2026-12-12: main (`fac22307`) had **155** stale probes. Branch `fix/opencode-tools-mcp-2026-12` made
  27 more stale across 13 specs, its own cover specs included, because its fixes rewrote the lines the
  cover step had probed. For the diff, run the checker on a detached worktree of main, then on HEAD;
  `comm -13` gives the branch's own. A spec re-run after repointing still ends rc=1 when one of its
  pre-existing stale probes is refused, for example `review1201Misc` "E3". Read the tail of the run
  before blaming the repoint.

**Never alongside another test run (2026-11-27).** A probe edits the source file on disk for the whole
suite run, so any other `bun test` that imports it meanwhile sees the mutation — parallel agents'
runs go red for no reason of theirs. With cover work fanned out to agents, each writes its spec and
the main thread runs the specs one at a time after every agent has finished.

**Token-count fixtures (2026-11-26).** A probe on code whose output is token-counted (Read's
pages) changes what is counted, and the VCR layer records a `token-count-*.json` for each new
body: one probe run left nine. Delete the untracked ones after the run and confirm the real
suites need none of them with `CI=1 bun test …`, which throws "Fixture missing" otherwise.

**Parallel runs in throwaway copies (2026-12-14).** The one-at-a-time rule above is about the live
tree. Each spec can get its own copy instead:
`rsync -a --exclude node_modules --exclude .git --exclude dist --exclude coverage <repo>/ <scratch>/probes/<name>/`
(about 70 MB), then `ln -s <repo>/node_modules` into it, and run break-probe from the copy's root
inside `systemd-run --user --scope -p MemoryMax=10G -p MemorySwapMax=0`. Seven specs started at once
while two cover agents were still testing the live tree; mcp/utils, shared and claude streaming came
back all red (59, 71, 71). The red-baseline refusal is what makes a copy safe: a test that breaks
only in the copy stops the run instead of certifying it. That happened once. A FilePermissionDialog
test asserted a symlink target under the checkout, and the longer scratchpad path wrapped inside the
Ink frame. The fix compares whitespace-stripped text, which also covers long CI checkout paths. The
copy has no `.git`, so a suite that needs git refuses at baseline too.

**A green probe can be hidden by a callee's fallback (2026-12-14).** In `agentToolCallCover.json`, "the
main thread drops its plan's slug" (`AgentTool.tsx` `? getPlanSlug()` → `? undefined`) turned nothing
red. The suite was not missing a case: `runAgent` re-resolves the main thread's plan itself when nothing
is inherited, so for an ordinary child the mutation changed no observable value. A fork skips that
fallback, and a fork test from the main thread with an active plan went red under the probe. Before
writing off a green probe as unreachable, or adding a second test on the same path, look downstream for
code that recomputes the value, and test the path that bypasses it.

**Copies built from a commit, not from the live tree (2026-12-15).** Once agents are editing the
tree, an rsync copy also picks up whatever they have half-written. So build the copy with
`git archive <commit>` and lay only the change under test on top of it. Then make it a git repo,
because suites call `git ls-files`: run `git init` and add `node_modules` to `.git/info/exclude`
before `git add -A`. A tracked `node_modules` link made `upstreamCodename.test.ts` read a directory
and fail with EISDIR. A copy without `dist/` fails ten suites by design: the "bundle exists" checks,
the `--help` snapshots and the shipped system prompt. Compare failure names, not counts.

**A copy made during a build holds another program (2026-12-31).** `bun run build` rewrites 178 source
files in place (`feature()` folded to `if (false)`) and puts them back at the end. A `cp -Rc` of the tree
started in that window took the rewritten ones, so its probes would have certified code that is in no
commit. Build first and copy after, or check the commit out and apply the diff. Either way
`diff -rq <tree>/src <copy>/src` has to print nothing before the first probe runs.

**Give each probe only the suites that can catch it (2026-12-31, #453).** Every probe runs the whole
`test` list. With twelve suites behind each of 37 probes, a busy machine had done four when the run was
stopped. Split by source into three scratch specs of four suites each, one copy per spec and all at once,
the same 37 ended in one short run. A probe that turns nothing red there needs the full list before it
counts as a finding. Under load, look also for probes whose only red test is a slow one: that can be a
timeout and no catch.
