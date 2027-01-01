---
name: break-probe-harness
description: break-probe.ts runs break-and-restore over a JSON spec; a probe turning nothing red is the finding
type: reference
verified: 2027-01-01
---

Break-and-restore is how a new test proves it guards something. The method is in `docs/tech/testing/reference.md`
("Break-and-restore, run as a batch"). The tool:

```
bun run scripts/migrations/break-probe.ts scripts/migrations/probes/<spec>.json
```

For each probe it mutates ONE exact string in a production file, runs the named suites, records which tests went red, and
writes the original text back in a `finally`, checked byte by byte at the end. **A probe that turns nothing red is the
finding**: the line it mutated is not guarded, and the test claiming to cover it passes for some other reason. The run
itself fails when that happens.

Spec shape (`test` may be a list; `source` may be overridden per probe):

```json
{ "test": ["path/a.test.ts"], "source": "src/x.ts",
  "probes": [{ "name": "...", "comment": "...", "find": "...", "replace": "..." }] }
```

339 specs are committed (2027-01-01). They are the evidence for the suites they name and stay re-runnable after later
refactors, so add one rather than doing a throwaway manual pass.

**Writing one:**
- Keep every replacement parseable (`if (x) void 0`, not an empty line): a syntax error can hang `bun test`.
- Give a fake sleep a clock it advances, or a probe that removes a loop's exit never ends.
- Give each probe only the suites that can catch it, since every probe runs the whole `test` list. One that turns nothing
  red needs the full list before it counts as a finding.

**Running it:**
- Never in a tree where anything else runs tests or a build: it edits the source on disk, and others import the mutation.
  Each spec can have a copy of its own, all at once. Build the copy from a commit (`git archive <commit>`, or a `cp -Rc`
  made after the build ended) with the change on top, link `node_modules` into it, `git init`, put `node_modules` in
  `.git/info/exclude` and `git add -A`, because suites call `git ls-files`. `diff -rq <tree>/src <copy>/src` has to print
  nothing first. Without `dist/` ten suites fail by design.
- `find` must match exactly once. If not, the probe is refused with `?` and the spec never says "every probe met its
  expectation": read the tail of the run, not its exit status. About 150 older probes on `main` are stale. Repoint the ones
  your branch moved, by counting each `find` in its source on `main` and on HEAD, and leave the rest.
- A suite past ten times the baseline's time (at least a minute) or 8 GB of memory is killed and counted red (`killed: …`).
  After a crash or an OOM, `git diff` the probed source before anything else.
- Afterwards, delete the untracked `token-count-*.json` a probe may have recorded, and confirm with `CI=1 bun test …`.

**Reading it:** when nothing goes red, look for these before adding a test:
- the precondition was never there, so the result is empty with the gate deleted too: seed it, and add a control arm;
- something downstream computes the value again: test the path that skips it;
- the line is unreachable, which is a documentation job ([[tier3-file-split-history]]).

And a probe whose only red test is a slow one, on a busy machine, may be a timeout and no catch.

What each rule cost is in [[break-probe-history]]. Related: [[characterization-net-before-deletion]],
[[tier3-file-split-roadmap]], [[mac-local-test-runs]] for a Mac.
