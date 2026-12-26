---
name: edit-method-census-2026-10-21
description: Bash-first steer makes Claude Code edit via Bash (98% vs Claudin 3%, Opus 5.5); A/B cost-neutral
type: project
verified: 2026-12-24
---

Claude Code edits through Bash and Claudin through Edit and Patch. In paired Opus 5.5 benches it was 42
of 43 edits against 1 of 36. On Sonnet 5.5 both write python heredocs: that is the model's own habit,
and Claudin's "Edit (not sed/awk)" text does not move it. Real traffic: Claudin's Opus made 14% of its
edits through Bash, Claude Code's Opus 41 of 52.

**Why:** in auto and in bypass mode, Claude Code 2.1.304 attaches an `auto_mode` note with `bashFirst`
("Do your work through the Bash tool wherever it can"). The variant is assigned per session; the env
vars `CLAUDE_CODE_THRIFTY_SONIC` and `CLAUDE_CODE_COZY_TEAPOT` pin it. With the steer off, Claude Code
on Opus still made 79% of its edits through Bash, so the steer is not the only reason.

**How to apply:**
- A Claude Code arm run with `--dangerously-skip-permissions` edits with Bash by design. Comparing
  edit shape, read gate or own writes against it compares prompts, not models. Run it in `default` or
  `acceptEdits`, or pin the variant.
- Steering Claudin to Bash is cost-neutral: Opus medium, N=5, bash-first −6% against placebo −4.4%,
  all ranges overlap. It is off, see [[patch-thinking-levers-not-promoted]].

**What it led to: own writes.** Of 2,146 "file modified, either by the user or by a linter" notes in
Sep-Oct, at most 5% had no call of the model's own that could explain them. `settleOwnWrites`
(`src/agent/attachments/ownWrites.ts`, `CLAUDIN_OWN_WRITES=0` turns it off) replaces the note with one
line that names the files.
- The live A/B (N=3) removed every note but missed its cost gate: $0.998 against $0.926, from
  different exploration paths and not from re-reads.
- The branch-point replay settled it: 10 branch points, 4 sends each. The next action checked the
  named file in 0 of 40 samples with the notes and in 0 of 40 with the line, for a context 367-1,627
  tokens smaller per event. The user turned it on that day.
- What the censuses found since: [[own-writes-next-census-checks]]. The parked decision it closed:
  [[bash-read-lane]].

The full tables are in this file's git history before 2026-12-24.
