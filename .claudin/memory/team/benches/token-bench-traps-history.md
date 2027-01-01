---
name: token-bench-traps-history
description: "The cases behind the token-bench checklist, with their numbers and the setups that avoid each trap"
type: project
---

The checklist is [[token-bench-measurement-traps]]. This is where each line of it comes from.

Learned 2026-08-09 building `scripts/bench/ab/read-outline-pivot-ab.ts`. Each of
these produced a confidently wrong number that survived a first review and only
fell to a direct check, so verify them explicitly in any new bench.

**`--allowedTools` does not remove tools — use `--tools X --strict-mcp-config`.**
It only ever produces *allow* rules, and registry filtering happens exclusively
through *deny* rules (`getTools` → `filterToolsByDenyRules`, src/tools/tools.ts:383).
Measured on one prompt: **40 tools visible** under `--allowedTools Read,Glob`,
with Grep, Bash and Agent present and callable, versus **exactly 2** under
`--tools Read,Glob --strict-mcp-config`. `--tools` inverts the list into deny
rules (src/permissions/permissionSetup.ts:866-876), which is what actually
deletes them; `--strict-mcp-config` is needed alongside because `--tools` leaves
MCP tools untouched. The first run of the pivot bench had arm A reach for Grep
twice while arm B never did — that arm never exercised the tool under test.
Always report the per-arm tool mix so an escape is visible, not silent.

**Usage rows are per content block, not per message.** The transcript writes one
line per block, all sharing `message.id`: `input` and `cache_*` repeat
identically, but `output_tokens` **grows** as the message streams. Summing every
line multiplies the input and cache terms; keeping the first sighting undercut
output by **104× in one arm and 17.8× in the other** on the same run. Neither
error is uniform across arms, so neither preserves even the ratio. Take the max
per `message.id`.

**Whichever arm runs first pays the cold prompt cache.** The second inherits the
warm prefix even from a different cwd — worth ~19% of the measured gap here.
Alternate the arm order across reps.

**A metric can be structurally zero in one arm and look like a finding.**
"Follow-up reads of an outlined path" is necessarily 0 in the pivot-off arm
because no path is ever outlined there, so a reported "35 vs 0" compared nothing.
Define comparison metrics so both arms can produce a non-zero value.

**Cache read is usually the dominant term — do not proxy cost with a token sum
that drops it.** `input + output + cacheWrite` excluded the largest line item and
inverted the conclusion. Price all four terms.

**A median over N=3 can still be a non-finding — check whether the ranges
overlap.** The pivot bench's cost went 2.01× → 2.35× → **1.30× median at N=3**,
and at that point the cheapest pivot-ON run was cheaper than the priciest
pivot-OFF one. Overlapping ranges mean no cost claim, however clean the median
looks. In the same run three other metrics (turns, end context, wall time)
separated with no overlap at all — so report per-metric separation, never one
headline multiple.

**Counting that an outline appeared does not prove WHICH text was served.** The
wording arm's guard checked `pivots > 0` and tool escapes, which both pass when
a stale `dist/` puts the *identical* footer in both arms — the run then reads as
a clean null and nothing in the numbers gives it away. This nearly went
unnoticed once: a `grep -c` for the new header returned 0 on every chunk and
looked like proof the dev bundle was stale, when it was ripgrep omitting an
over-long minified line; a direct `Read` of that line showed the fix present.
Assert the served text per arm (`servedFullHint`, added 2026-08-09) and abort on
rep 1, before paying for the reps. Corollary for the tooling: on a minified
bundle prefer a ranged `Read` over `grep -c`, whose long-line omission is silent.

**In a cross-CLI bench, the stream can under-report ONE arm's output.** Measured
2026-08-12 building `scripts/bench/ab/cli-search-edit-ab.ts` (claudindev vs
claude, same task): summing max-per-`message.id` over `--output-format
stream-json` gave claude **242** output tokens against its own transcript's
**4,333** — 17.9x — while `input`, `cache_read` and `cache_creation` matched to
the token, and claudin's stream and transcript agreed exactly on the same run.
claude's stream flushes an early usage snapshot; the final one only reaches
`~/.claude/projects/<slug>/<sid>.jsonl`. So the usual "fall back to the
transcript when the stream is empty" guard fires for neither arm and the
undercount survives. MERGE the two sources by message id, max per field, and
print which arm needed the merge. A cross-CLI bench must never assume the two
CLIs flush usage at the same point.

**A null is only publishable if the arms were verifiably different.** Both the
2026-08-08 and 2026-08-09 wording runs produced nulls; only the second is worth
citing, because only it proved the arms served different text. Before recording
"no effect", show the manipulation landed.

**A never-sent prompt pays its whole prefix as a cache WRITE on its first run.**
Measured 2026-09-24 on the prompts v2 smoke (N=1, [[prompts-v2-2026-09]]): claudindev's
first request read 18.3k of its prefix from the global cache (the day's earlier runs had
written it) and wrote 9.5k; the v2 arm, whose bytes had never been sent, read 0 and wrote
19.7k. Its "prefix" cost came out **+22% on a prefix 29% smaller**. Warm a new prompt's
prefix before rep 1, or read prefix cost from later reps — never size a new prompt's
saving from an N=1 smoke.

**stream-json carries each tool result twice.** A `user` event holds the `tool_result` block
and, beside it, a `tool_use_result` copy of the same text, so a substring count over the raw
stream counts every result twice: `memory-write-ab.ts` reported 6 guard refusals where there
were 3 (2026-09-29, fixed in the harness). Count per `tool_use_id` over the parsed
`tool_result` blocks. Assistant events are doubled too
([[stream-json-duplicate-assistant-events]]).

**A reused scratch cwd changes the prompt between runs.** `wire-diff.ts --raw` on the Codex
replay branch (2026-10-17) came out 5 characters longer than the `main` baseline recorded
an hour earlier in the same directory: an earlier run had left an untracked `.claudin/`
there, and the gitStatus block in the first user message read `?? .claudin/` instead of
`(clean)`. Session UUIDs already differ per run. Compare after normalizing both, or give
every run a fresh git repo, and diff the two `main` runs against each other as the placebo.

**A run directory under /tmp does not outlive the host.** The classifier A/B
(`classifier-cache-ab.ts`, 2026-11-11/12) ran its two reps as two one-rep runs so the
account's 5-hour window could reset between them; the host rebooted in between and took rep
1's `/tmp/classifier-cache-ab/<stamp>` with it (the session scratchpad lives under /tmp too).
`--report=<run 1>,<run 2>` could no longer merge them, the mean gates had to be worked out by
hand from the two tables, and rep 2's new finding (which decisions went to the classifier's
second stage) had no rep-1 counterpart. Commit each rep's report as soon as it finishes, and
copy the raw run dir outside /tmp when a later rep will be compared against it.

**`wire-diff.ts` strips every `CLAUDIN_*` variable from the child, so `CLAUDIN_CONFIG_DIR`
cannot be passed in.** Otherwise it runs each arm on the REAL config, which sends a
`claudindev` whose active profile is not Anthropic to that provider. On 2026-11-24 the
active profile was Codex in one project and Anthropic globally. The setup that compared
`main` with a branch on a throwaway config:
- `bun run build` on each side, with each `dist/` copied to `<scratch>/wire/dist-main` and
  `<scratch>/wire/dist-branch`. A `node_modules` symlink to the repo's goes beside them,
  because the bundle keeps its externals.
- One wrapper script per arm, which exports `CLAUDIN_CONFIG_DIR` (a `config.json` holding
  one Anthropic profile with a mock `apiKey` and `hasCompletedOnboarding`) and then runs
  `exec node <dist>/cli.mjs "$@"`.
- `--a=<wrapper-main> --b=<wrapper-branch> --raw`, then diff `/tmp/wire-A.json` and
  `/tmp/wire-B.json` after `jq -S` with the UUIDs replaced.

**Fixture-shaped traps (the `READ_CLIP_PIN` A/B, 2026-07-25).** Each made the feature unmeasurable:
- A file of ≥250 lines and ≥10k chars was auto-outlined, which marks the entry a partial view and
  disqualifies dedup, so the stand-down could never fire. Pick re-read fixtures under 250 lines.
- `--revisits` adds ONE extra pass; a clip → re-read loop needs the same range read a third time
  (`--passes`).
- A build from before #437 answers a same-input re-read within 60 s from a local cache, without running
  `call()`. With one in an arm, set `CLAUDIN_DISABLE_TOOL_RESULT_CACHE=1` or space revisits past 60 s,
  or the early passes measure the cache.
- The released binary against the working tree prices everything since the release (there, a
  2.0k larger system+tools block). To cost one branch, A/B the same binary against its killswitch.
- A headless `-p` reading run may never clip at all: check that a clip fired before reading the
  result. That A/B ended inconclusive for exactly these reasons.

**Grade every run before believing its tokens** (`cli-search-edit-ab.ts`, 2026-08-12, and its
three-arm sibling `three-cli-ab.ts`, 2026-09-22). The cheapest way to finish an edit task is to do
less of it. Those benches use the bundler as the oracle (named ESM imports, one reached through an
alias, so a missed call site fails `bun build`), plus decoys that a blind `s///g` trips, and
`--dry-run` proves every gate for zero tokens. On 08-12 Claude Code cost +86% with a 70.5k first
turn; on 09-22 (Sonnet 5, N=3, 9/9 PASS) its first turn was 32.4k, level with Claudin's, and cost
tied ($0.150 / $0.147 / $0.146). Shape still separated: Claudin landed the five edits in one Patch
after Grep ruled out five candidates, Claude Code read all ten and sent five Edits. When two arms
are the same product, report separation pairwise.

**Harness traps reported on `delegation-steer-ab.ts` (2026-09-23, not re-checked since).**
`--replay=a.json,b.json` merges by rep NUMBER, so two runs that each start at r1 collapse into one
rep: renumber the second first. The replay also rewrites `report.md` in the first file's run dir.
In the shared modules, `forkBench.priceFor` matched `/opus-5/` first and priced Opus 5.5 as Opus 5,
`runHeadless` hands the child the host's whole env, and `transcriptPath`/`loadSession` sanitize
only `/` in the cwd, so a workspace path with `.` or `_` finds no transcript. Until 2026-09-25
`scanTranscript` skipped `isSidechain` records and priced every child at the parent's model: for
an older run, cite the CLI's `total_cost_usd`.

**Why:** every number this bench produced before the last fix was wrong, and not
conservatively so — 2.01× and 2.35× both looked defensible and both died to a
direct check. The errors did not push in a consistent direction, so "it is
roughly this" was never available; only the separated metrics were.

**How to apply:** when writing or reading any headless token/cost bench in this
repo, check these five before trusting a delta; treat a run where any arm used a
tool outside its gate as discarded. See [[auto-outline-pivot-false-cap-claim]]
for the bench these came from; the fixture-shaped traps are above.
