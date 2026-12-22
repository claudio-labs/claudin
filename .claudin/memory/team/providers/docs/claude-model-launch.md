---
name: claude-model-launch
description: A new Claude model starts from the launch capture and parity fixtures, using past launch PRs
type: reference
paths:
  - src/providers/model/claudeCodeParity.test.ts
  - src/providers/model/model.ts
---

**Doc:** `scripts/bench/ab/model-launch-capture.ts` (header: the three-turn capture, the four
thinking replays, the harness traps) and `docs/tech/opus-5-5/wire-capture.md` (the first launch
capture). Templates: #237 (`e93a66cc`, Opus 5 → 5.5), #267 (`accf40ee`, Sonnet 5.5 as the
default Sonnet, 2026-09-29), and #348 (`b6d9c03e`, Fable 5.2, 2026-11-10, Claude Code 2.1.322 —
`docs/tech/fable-5-2/wire-capture.md`, the closest template for a version bump inside a tier).

**Covers:**
- The sites: 41 `@[MODEL LAUNCH]` markers across 23 files (2026-09-29).
- The trap every launch hits: the new id CONTAINS the previous one (`claude-sonnet-5-5` ⊃
  `claude-sonnet-5`), so capability predicates (`includes('sonnet-5')`) already fire, while
  every site that resolves a VERSION — canonical name, marketing name, cutoff, commit
  attribution, 3P fallbacks, the Bedrock profile match — needs the new branch placed first.
  Gateways send dotted ids (`claude-sonnet-5.5`), handled in the canonicalizer.
- Parity: `--fixtures` writes Claude Code's request shape and its baked catalog entry (default
  effort, cutoff, max output, pricing tier) to `src/providers/model/__fixtures__/claude-code-wire/<cc version>/`;
  `claudeCodeParity.test.ts` asserts Claudin against them — run it RED before the source change.
- Policy so far: the tier's 1P default and its alias move to the new model. The overall 1P
  default follows Claude Code's catalog `best`: Fable 5.2 moved `fable` while Opus 5.5 stayed
  the default (#348). 3P defaults stay where Claude Code's `per_provider` map keeps them
  (Sonnet 4.5 on Bedrock/Vertex/Foundry). A model that enforces preserved thinking goes in
  `modelSupportsThinkingBlockBinding`.
- This account predates 2026-08-31, so the preserved-thinking 400 cannot be reproduced on it:
  a green `strip` replay proves nothing about enforcement.
- Haiku 5.5 (2026-10-07, Claude Code 2.1.293) inverted the trap: its id contains no older id,
  but every predicate reading `haiku` as "small legacy model" matched it (effort, adaptive
  thinking, 1M, tool search, max output). It is also the 1P small fast model, so side
  queries reach it: replayed `temperature: 0` / `top_p` are a 400, hence
  `modelRejectsSamplingParams`. First tiered price: `ModelCosts.longPrompt` (>100K prompt).
  To capture against a Claude Code newer than the installed one, `npm pack` its
  `-linux-x64` package and put it first on PATH.
- Fable 5.2 (2026-11-10) added three traps:
  - **mise.** `which claude` resolves to `/usr/bin/mise`, so the catalog read came out
    empty. The capture now refuses to run. Use
    `PATH=~/.local/share/mise/installs/claude/latest:$PATH`.
  - **The user's `settings.json` pins `effortLevel: "high"`.** A live wire check of a
    model's default effort needs a throwaway `CLAUDIN_CONFIG_DIR` with a dummy Anthropic
    profile, run with `--bare`. The 401 does not matter; the proxy keeps the body.
  - **Do not run `codegen:reasoning-catalog` inside a launch PR.** On 2026-11-10 it brought
    about 300 lines of unrelated models.dev drift, dropped endpoints included. The runtime
    refresh already lists new models.
- Claude Code also migrates pins between versions (`fable51ToFableAlias`). Grep the
  binary for `migration_` before deciding whether Claudin needs one.
- `claudeCodeParity.test.ts` lists the fixture models and the `TIERS` names by hand. A new
  fixture means editing both.
- **Opus 5.6 + Sonnet 5.6 (2026-12-21) was the first launch registered WITHOUT a capture.**
  Both ids came from `platform.claude.com/docs/en/models/{opus,sonnet}-5-6/overview`, so
  there is no `__fixtures__/claude-code-wire/` entry and `claudeCodeParity.test.ts` does
  not cover them — `opus56.test.ts` / `sonnet56.test.ts` assert against the docs instead.
  What the docs give: 1M context, 128K output, `medium` default effort, $4/$20 (Opus) and
  $2/$10 (Sonnet), adaptive thinking always on, cutoff October 2026 (stated for Opus,
  INFERRED for Sonnet from the shared launch day). Three things were decided rather than
  measured and are the first to revisit: `modelSupportsThinkingBlockBinding` lists both on
  inheritance from 5.5, `getOpus56CostTier`'s fast-mode rate is 5.5's unpublished $8/$40,
  and `progressUpdateHint` still hides the " · summarized" suffix for 5.5 only, since 5.6's
  prompt bundle is unknown. No pin migration shipped: a user on 5.5 stays there.
- The picker now carries TWO generations per tier, not three. Opus 5 and Sonnet 5 left the
  first-party lists when 5.6 arrived (still resolvable by explicit id), which is what keeps
  `getClaudeDualContextOptions` from growing by one row per launch.
- Two suites fail on the DEFAULT moving, in a way the grep for the old id does not find:
  `modelOptions.dualcontext.test.ts` asserts the alias row's LABEL, and
  `ModelPicker.test.tsx` mounts with `initial: '<the current flagship id>'` so that the
  `opus` alias row is the focused one. Re-pin the fixture id, don't relabel the row.

**Start here when:** a new Claude model ships.

**Kept in sync by:** each launch PR — commit its fixtures and extend this list.
