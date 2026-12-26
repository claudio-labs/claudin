---
name: edit-until
description: Edit takes `until`, a long block by its two ends; on by default since 2026-12-26, cost level
type: project
scope: src/tools/FileEditTool/until.ts
impact: functional
paths:
  - "src/tools/FileEditTool/**"
---

**Decision:** Edit has an `until` field, on by default; `CLAUDIN_EDIT_UNTIL=0` takes it out of the
schema. It covers whole lines, from the one where `old_string` starts to the one before the next
occurrence of `until`.

**Why:** an Edit quotes every line it takes out, so long blocks were cut with a Python script
through Bash: 114 times in 18 days on one Mac, with no diff before the write and no sure
`/rewind`. In the A/B (Sonnet 5.6, N=8) the model used `until` on 32 of 32 long blocks, every
session was right, and the median cost was $0.090 against $0.103 for the placebo. The ranges
overlap: what it buys is the diff, not tokens.

**What changes for a teammate:**
- `resolveInput` turns it into a plain Edit, so permission, hooks, the classifier and `call()`
  see an ordinary `old_string`. Whatever keeps it from being one must refuse the call: run as
  sent, `old_string` alone would be replaced.
- The transcript keeps the short form. Code that reads an Edit's input from there sees the first
  anchor, not the block: the rejected preview expands it (`loadRejectionDiff`), and `/insights`
  still counts too few removed lines.
- It needs the file read, any Read, because the call does not quote what it takes out.
- The next occurrence of `until` ends the block, also one inside the block the model meant; the
  result names the lines and says when `until` occurs again further down.
- The field goes out as a plain optional string. `.nullish()` would send
  `"type": ["string", "null"]`, which no other built-in tool sends and a Gemini endpoint is
  reported to refuse with a 400.

**Rejected:** a delete or replace by symbol, or by line numbers. At most a third of those script
cuts start at a whole declaration, and line numbers go stale with the first edit.

**Evidence:** `scripts/bench/results/edit-until-2026-12.md`; the first run failed on another Edit
bug, fixed apart, and the second had been settled as the one that decides.
`scripts/migrations/probes/editUntil.json` breaks each rule once. Only Sonnet 5.6 was measured.
Related: [[edit-any-read]].
