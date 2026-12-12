---
name: waitfor-timed-out-poll-guard-unobservable
description: WaitFor `!poll.timedOut` guard changed no outcome, its test guarded nothing — FIXED 2026-12-02
type: project
paths:
  - src/tools/WaitForTool/WaitForTool.ts
  - src/tools/WaitForTool/WaitForTool.test.ts
---

**Symptom:** removing `!poll.timedOut && ` from
`if (poll.code !== 0 && !poll.timedOut && isPermanentFailure(next))` in `WaitForTool.call` turns
nothing red. `WaitForTool.test.ts` "a poll that timed out does not count toward failing"
(added in 06fe9d85) claims to guard it, and its comment ("Counted, the wait would end after the
third poll instead of the fourth") is false. The probe "B4: a poll that timed out counts toward
failing" in `scripts/migrations/probes/review1201Misc.json` should therefore report NOTHING WENT RED.

**Where:** `WaitForTool.call`'s poll loop. Two facts make the clause an equivalent mutant:
- `ShellCommand.ts` prepends "Command timed out after <duration>" to stderr on every exit 143
  (`code === SIGTERM`), a script's own `exit 143` included, so a timed-out poll's text never
  equals the next poll's and `next === output` resets the count anyway.
- `if (poll.timedOut && polls > 1) break` ends the wait on any timed-out poll after the first,
  so only poll 1 can ever be a counted timeout.

**Repro:** a break-probe spec removing that clause, run over `WaitForTool.test.ts` +
`WaitForTool.census1201.test.ts` → 0 red (2026-12-02, branch fix/census-2026-12-01). The same
spec's control (adding "couldn't connect" to `PERMANENT_FAILURE_RE`) went red as it should.

**Status:** **Fix (2026-12-02, branch fix/census-2026-12-01, PR #384):** the clause was deleted rather than
documented: with both it and the note in place, neither could be broken alone and seen, while
the note alone is guarded by the existing test. The loop's comment and the test's comment now
name the note. The review1201Misc.json probe mutates `ShellCommand.ts`'s
`} else if (code === SIGTERM) {` instead, and the two census1201Agent.json probes that
searched for the old line were rewritten for the new one.

**Why not fixed:** fixed — see Status.

**How to apply:** if ShellCommand ever stops heading a real timeout's stderr with the note (moves it
to a field, rewords it per poll), put an explicit timed-out check back in WaitFor, don't loosen the
test.

**Since 2026-12-12 (branch `fix/opencode-tools-mcp-2026-12`, S2):** the note heads only a poll
ShellCommand itself killed for its timeout (`#killedWith === SIGTERM`), never a script's own
`exit 143`. The test that used `exit 143` as a timeout stand-in became "a command's own exit 143 is a
failure like any other" and ends at poll 3 (flipped on purpose). A real timed-out poll uses up the
wait's whole budget, because the per-poll timeout is what remains, so no later poll can follow it.
