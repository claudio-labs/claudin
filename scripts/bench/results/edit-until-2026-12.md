# `until` on Edit — 2026-12-26: on by default

`scripts/bench/ab/edit-until-ab.ts`, branch `fix/declaration-bounds`, `claude-sonnet-5-6`. One
headless session per run on a small TypeScript project, with four long blocks to take out: a
47-line function and its 33 lines of tests to delete, a 42-line function and a 38-line method to
rewrite. Three arms, 8 sessions each, in rotating order: `base`, `placebo` (a variable nothing
reads) and `until`.

## Gate, fixed before the first run

| In the `until` arm | Run 1 | Run 2 |
|---|---|---|
| at least half of the long blocks go through `until` | 32 of 32 | 32 of 32 |
| every session passes every check | 5 of 8, FAIL | 8 of 8 |
| median cost no higher than the placebo's | $0.099 against $0.096, FAIL | $0.090 against $0.103 |

**Run 1 failed on another bug.** The prompt also asks to drop a name from an import. In 7 of the 8
`until` sessions the model sent a plain Edit, `import { legacyDiscount, ` → `import { `, and Edit
wrote `import {orderTotal`: it stripped the space `new_string` ends on, although the file goes on
after it. Five sessions paid for one more Edit to put it back and three did not notice. The other
arms edited with Patch, which does not do that. No Edit with `until` was wrong.

The bug was fixed in a commit of its own, and the whole A/B ran again from scratch with the same
gate. That the second run would decide, either way, was settled before it started.

## Run 2

| Arm | Sessions right | Median cost | Range | Requests, median | Long blocks edited with |
|---|---|---|---|---|---|
| base | 8 of 8 | $0.098 | $0.082–0.117 | 4 | Patch, or a script in Bash |
| placebo | 8 of 8 | $0.103 | $0.082–0.115 | 4 | Patch |
| until | 8 of 8 | $0.090 | $0.075–0.105 | 4 | Edit with `until`, 32 of 32 |

The two runs cost $4.75 at list prices.

## Run 3, with the field a plain string

Same gate, same prompt, $2.44. Between run 2 and this one the field changed its type in the request,
from `["string", "null"]` to `"string"`; the rest of a session's first request is the same.

| In the `until` arm | Run 3 |
|---|---|
| at least half of the long blocks go through `until` | 16 of 32 |
| every session passes every check | 8 of 8 |
| median cost no higher than the placebo's | $0.097 against $0.103 |

The gate passes, at its limit. A session takes all four blocks with `until` or none: 16 of 16
sessions took it in runs 1 and 2, 4 of 8 in this one (Fisher, p = 0.007).

## Is it the type? Rule fixed before the run

`plain` sends the field as `"string"` and `nullable` as `["string", "null"]`: 12 sessions each,
alternating, on one build that differs in nothing else. If at least 4 more sessions take `until`
under `nullable`, the field goes out that way, and as a plain string where a list of types is
refused. Otherwise the plain string stays.

| | Sessions that took `until` | Long blocks edited with it | Sessions right | Median cost |
|---|---|---|---|---|
| plain | 2 of 12 | 8 of 48 | 12 of 12 | $0.085 |
| nullable | 8 of 12 | 32 of 48 | 12 of 12 | $0.081 |

It is the type: 6 more sessions (Fisher, p = 0.036). On Anthropic's own API the field goes out as
`["string", "null"]`. Every other endpoint gets the plain string: Gemini behind an OpenAI-style one
answers a list of types with a 400, which would fail every request there.

The login lent to the bench was renewed after the first pair, and the API refused the 22 sessions
that came next. They are no result: the pair counts, the other 11 ran afterwards, and the bench now
stops at the first refusal. The comparison cost $2.16, and everything here $9.35.

## What this does not say

- The ranges overlap, so the 13% is no measured saving. It says `until` costs no more.
- One model and one small project. No other model was tried, nor Claude on Bedrock or Vertex, which
  get the plain string.
- Here the alternative was mostly a Patch. In real sessions it is often a Python script, and
  whether `until` takes the place of those is for the next census to say: count the
  `s[:s.index(…)]` cuts against the Edits that carry `until`.
