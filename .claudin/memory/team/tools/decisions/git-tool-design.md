---
name: git-tool-design
description: "Git tool design record (shipped 2026-08-04): batched git+gh, delegated permissions, no re-run delta"
type: project
scope: tools/git
impact: structural
---

**Scope:** this file owns the Git tool itself — the design decisions, the numbers
that are citable, and the traps found building it. Its place in the ranked
token-efficiency queue, and the 760-session sizing that picked it, are D2 of
[[dev-tooling-token-roadmap]].

**Decision:** `Git({commands: [...]})` — one tool over **all** of git and gh, reads and
mutations, landed on branch `feat/git-tool`. Each element is a verbatim shell command; shell
composition is refused and stays in Bash.

**Why:** the decisions below are not derivable from the code, and two of them
were reached by discarding an intuition that measurement killed.

**What changes for a teammate:** cite the numbers in the "what to cite" list and no others.
When touching the tool, read the four traps before changing behaviour.

**Rejected:** a `git pull --autostash` hint for a pull that would overwrite local changes (built and taken back in
the review of #328, 2026-10-30). That refusal means the incoming commits touch the dirty files, so following the hint
left a conflicted tree, exit 0 and the stash kept. A refused rebase does get `git rebase --autostash`.

**Evidence:** none recorded.

## The design decisions that are not obvious from the code

- **Permissions delegate to `bashToolHasPermission`** with a synthesized
  `{command}` per element. That function is a ~900-line security pipeline
  (tree-sitter AST parse, `checkSemantics`, sandbox auto-allow, exact/prefix
  rules, classifier deny/ask, path constraints, the cd+git bare-repo guard,
  injection checks). Delegating means existing `Bash(git push:*)` rules apply
  with zero migration. **Never reimplement any of it in the tool.**
- The delegate returns `updatedInput: <its own synthesized Bash input>` and the
  harness applies that verbatim, so the tool echoes its OWN input on allow. This
  is the bug that made `apply_patch` dead on arrival in auto/bypass mode
  ([[checkbatchwrite-updatedinput-clobbers-input]]).
- **The permission dialog needed a dedicated component.** Unknown tools fall to
  `FallbackPermissionRequest`, whose "don't ask again" saves a TOOL-WIDE rule —
  one click would have granted `push --force`. `GitPermissionRequest` saves
  `Bash(<binary> <sub>:*)` instead.
- **Grammar allows quotes, refuses operators.** The shared redirect's
  composition regex counts `'`/`"` as composition, which is right for deciding
  what stays in Bash but would make `git commit -m "…"` inexpressible.
- **`isReadOnly` is per command and fails closed**, which is what lets
  `git diff` run inside plan mode while `git commit` does not. `git fetch` is a
  WRITE (it moves refs); `gh pr checkout` is a write despite the family;
  `git -c` is never read-only.
- **What runs unasked goes by the shell tools' flag lists, not by the grammar**
  (2026-12-24). `readOnly.ts` takes Bash's own verdict on a git command, and
  `ghReadOnly.ts` the gh list PowerShell uses; both know what each flag takes. The
  grammar's `readOnly` goes by the subcommand and only says how to take an exit
  code (`looksReadOnly`). To make a command a read, add it with its flags to
  `src/platform/shell/readOnlyCommandValidation.ts`, never to the grammar. A `cwd`
  or a leading `git -C` has to name the root of a checkout of the same repository
  (`isCheckoutRootOf`), and `gh api graphql` has to carry a document that only
  queries.

## What to cite (and what not to)

- Replay over the recorded corpus (`scripts/bench/tokens/git-summarizer-replay.ts`):
  **30.6% take** on addressable calls, 27.4% projected with trim tails stripped.
  `git diff` 37%, `gh run` 42%, `gh pr` 34%.
- Live A/B (1 run/arm, 15 turns, Sonnet 5, one build with
  `CLAUDIN_DISABLE_GIT_TOOL=1` as "before"): cost **−11.5%**, cache_creation
  **−24.6%**, cache_read −10.6%, input −7.4%.
- **Do NOT cite batching.** The list input was justified as collapsing bursts,
  but Bash already batches with `&&` at 1.50 git commands per call vs the tool's
  1.46, and calls-per-burst went UP (4.00 → 4.33) because the one-shot redirect
  refusal costs an extra call. The win is payload and cache.
- **Do NOT cite `git log`.** It got no summarizer: the Bash output filter's
  `--oneline` rewrite already took everything and the replay showed no headroom.
  A summarizer that fires for no gain is one more thing that can be wrong.

## Four traps found building it

1. **The bash provider pins PATH at the process's first `exec()`.** The snapshot
   it writes is `source`d by every later command, so `process.env.PATH` set
   afterwards never reaches the child — under `bun test` that first exec usually
   belongs to another file, making a PATH-based fake binary unreachable.
   `CLAUDIN_ENV_FILE` is the supported way in (sourced after the snapshot,
   `bashProvider.ts:157-169`).
2. **Until 2027-01-01 the Bash output filter rewrote commands the tool ran**
   (`git status` → `--porcelain --branch`, `git log` → `--oneline`). It runs them
   as written now ([[bash-filter-only-noise]]), and the commit protocol asks for
   the short forms.
3. **Real git error text is not what you remember.** A stale push says
   `! [rejected] … (fetch first)` and never the words "non-fast-forward"; a
   pre-commit hook prints only the hook's own stderr with no git marker at all.
   Every pattern in `errors.ts` came from driving a fixture, not from memory.
4. **File-count pivots are useless for diffs** — 43 of 83 recorded unified diffs
   are single-file, so the pivot is on bytes (6 KB), not files.

## No re-run delta (removed 2027-01-01)

`delta.ts` answered a `git diff` sent again with the files that had changed. It
never ran: the old filter took out the `diff --git` lines it split on. Once they
came back it told a sub-agent, and a model whose context was compacted, that they
already had a diff they had never seen: its key knew neither. Of 528 recorded
diffs 2 were sent again in their conversation, none with a file that had not
changed, so it went.
