---
name: bashfilter-fixtures-byte-length-sensitive
description: Edit bash-filter samples keeping their byte length; reductionFloors.test.ts asserts percentages of them
type: feedback
---

**Scope:** this file owns the byte-length rule for EDITING a sample and the
incident that proves it. Where the corpus lives, and which fixtures each harness
actually loads, is [[bash-filter-sample-corpus-unified]].

When editing `src/tools/shared/outputFilter/Bash/__fixtures__/samples/*.txt`, replacements must
be byte-length-preserving.

**Why:** `reductionFloors.test.ts` asserts how much of each capture the table of
progress lines takes, in percent. Shortening a fixture changes that figure with
no change in the code: on 2026-07-19 a scrub of machine paths (`viudes`→`dev`,
6→3 chars) broke an assertion by 0.4 points until it was done again with the
equal-length `viudes`→`devusr`.

**How to apply:** For any find/replace across the sample dir, pick equal-length
placeholders, and update any test asserting a literal string from a sample.
After the edit run `bun run test src/tools/shared/outputFilter/Bash`.
