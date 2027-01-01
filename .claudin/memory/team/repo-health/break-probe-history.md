---
name: break-probe-history
description: "The dated cases behind each rule of break-probe-harness: hangs, stale specs, copies, false greens"
type: project
---

The rules are in [[break-probe-harness]]. This is what each one cost, for when a rule looks excessive.

**Nothing went red because the precondition was missing (#227).** The `companion_intro` probe reported *"NOTHING WENT
RED"*: without an adopted companion `getCompanion()` returns undefined, so the producer returned `[]` with the gate deleted
too, and the test certified nothing. Fix: seed the precondition (`saveGlobalConfig` an actual companion) so an empty result
can only come from the gate, and add a control arm asserting the main thread still gets it. See
[[attachment-producers-leak-parent-state]].

**Hidden by a callee's fallback (2026-12-14).** In `agentToolCallCover.json`, "the main thread drops its plan's slug"
(`AgentTool.tsx` `? getPlanSlug()` → `? undefined`) turned nothing red. The suite was not missing a case: `runAgent`
re-resolves the main thread's plan itself when nothing is inherited, so for an ordinary child the mutation changed no
observable value. A fork skips that fallback, and a fork test from the main thread with an active plan went red.

**A mutation that hangs the run.**
- 2026-10-10: a `replace` that left a syntax error (the `if` deleted before an `else`) hung `bun test` for 20 min, until the
  child was killed by hand. Before 2026-12-19 `replace` was a pattern, so `$&` or `$'` in it acted as one: it pasted the
  rest of the file into the mutation and hung a suite for 44 min. It is written literally now.
- 2026-11-30, `zaiOAuth.test.ts`: with `now: () => 0` and a no-op `sleep`, a probe that removes a poll loop's exit loops
  forever. The spec sat 30 min on its third probe.
- 2026-12-12: deleting PowerShellTool's interrupt guard (`… && !interruptBackgroundingStarted`) makes the progress loop wake
  itself every turn. The suite reached 41 GB until systemd-oomd killed the terminal tab three times, leaving `if (false)` in
  the source each time. The 8 GB limit came from that.

**Stale probes on `main`.**
- 2026-11-24: of the 11 specs that read the Codex catalog, effort and context files, 5 probes were refused:
  `codexReasoningReplay` "KEEP: the render rebuilds a call without its backend id" (`normalize.ts`), `haiku55` "max output:
  haiku 5.5 falls to 32K", `sonnet55` "max output…" and "block binding…", and `inheritedBugs20261023` "P5…", whose `find`
  matches twice in `openaiContextWindows.ts`.
- 2026-11-27 (b18319e1): a scratch checker found 132 probes that no longer match exactly once. `feat/mcp-2026-07-28` made 13
  more by moving the code they targeted.
- 2026-12-12 (`fac22307`): 155. `fix/opencode-tools-mcp-2026-12` made 27 more across 13 specs, its own cover specs
  included, because its fixes rewrote the lines the cover step had probed. A spec re-run after repointing still ends rc=1
  when one of its older stale probes is refused, for example `review1201Misc` "E3".

**Token-count fixtures (2026-11-26).** A probe on code whose output is token-counted (Read's pages) changes what is counted,
and the VCR layer records a `token-count-*.json` for each new body: one probe run left nine.

**Throwaway copies.**
- 2026-12-14: `rsync -a --exclude node_modules --exclude .git --exclude dist --exclude coverage <repo>/ <scratch>/<name>/`
  (about 70 MB) and a link to `node_modules`, inside `systemd-run --user --scope -p MemoryMax=10G -p MemorySwapMax=0`. Seven
  specs ran at once while two cover agents were still testing the live tree: mcp/utils, shared and claude streaming came
  back all red (59, 71, 71). Once a test broke only in the copy, and the red baseline stopped the run: a FilePermissionDialog
  test asserted a symlink target under the checkout, and the longer path wrapped inside the Ink frame. The fix compares
  whitespace-stripped text.
- 2026-12-15: once agents are editing the tree, a copy of it also picks up what they have half-written. A tracked
  `node_modules` link made `upstreamCodename.test.ts` read a directory and fail with EISDIR.
- 2026-12-31: `bun run build` rewrites 178 source files in place (`feature()` folded to `if (false)`) and puts them back at
  the end. A `cp -Rc` of the tree started in that window took the rewritten ones, so its probes would have certified code
  that is in no commit.
- 2026-12-31 (#453): with twelve suites behind each of 37 probes, a busy machine had done four when the run was stopped.
  Split by source into three specs of four suites each, one copy per spec and all at once, the same 37 ended in one run.

**Fixture traps that make a shell test guard nothing (2026-09-24, RunTests' wrapper).** A bash syntax error quotes the
command line back, so a sentinel written literally in the command "survives" the very failure the test is about: build it
with `printf '%s'`. And the persistent shell records its cwd (`pwd -P >| file`, joined with `&&`) only after a command that
exits 0, so a `preventCwdChanges` test must run a succeeding command.
