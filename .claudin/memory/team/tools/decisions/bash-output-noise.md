---
name: bash-output-noise
description: Since 2026-12-25 successful Bash/Git results drop gh's hint, redraws and repeated grep paths, by text
type: project
scope: tools/bash/output-filter
impact: functional
paths:
  - "src/tools/shared/outputFilter/Bash/noise.ts"
  - "src/tools/shared/outputFilter/Bash/groupMatchLines.ts"
---

**Decision:** a successful Bash or Git result loses three kinds of text that
tell the model nothing, whatever command printed them: the five bullets `gh`
adds for agents under an open pull request, the draws of a progress line the
next draw repeats, and the path grep prints on every match, which becomes one
`--- path ---` header per run of a file. The WaitFor note is no longer given
for a `sleep` inside a loop or any other block.

**Why:** in the 2026-12-07..25 census (8,083 Bash and 1,219 Git calls, 22.8M
chars) 76% of the chars came from a command with a pipe, where no spec acts
([[bash-filter-shape-wontfix]]). A rule that reads the text reaches those.
Replayed over that corpus the three take 540k chars (2.4%), and the notes
146k more. 156 of the 193 WaitFor notes held shell bash refuses
(`"command":"done; …"`), on retry loops that were one call already.

**What changes for a teammate:**
- Text that is noise in any command goes in `noise.ts`, not in a spec. A rule
  there must keep whatever `findErrorIndices` reads as an error, and must
  match its text exactly enough that a new wording comes back whole.
- A stage that rewrites lines runs after the cut (`regroup`), never before:
  the cut looks for errors in the lines as printed, and it used to take a
  header and leave its matches under another file's.
- A command that prints a file stays byte for byte, since the model edits
  from it. `modelDirectedRead` says `files` or `matches`, and only `matches`
  is grouped.
- A failing command is untouched by all of it, and the Git tool judges a
  failure on the raw text before any of it runs.
- In a census, WaitFor notes fall about 80% from this date on because loops no
  longer get one, not because the model polls less.

**Rejected:**
- Running `gh` with `CLAUDECODE` empty, which silences the hint. The model ran
  `gh event listen` 26 times, every one after seeing it.
- Keeping only the last draw, as a terminal does (`stripCarriageRewrites` in
  ContainerTool): an error printed between two draws would go with them.
- Dropping the Git note. The next read goes through Git 52% of the time after
  one, against 26% without.
- Grouping listings (`find`, `git ls-files`) by directory: 31k chars, less
  than the code is worth.
- Grouping behind the `grep-rg` spec, which a bare `grep -rn X src` matches:
  9 results and 2k chars in the census. A pipe or a chain takes the floor.

**Evidence:** `census1225Output.json` and `census1225Notes.json` (29
break-probes, all red); branch `perf/bash-output-noise`. Of the 300 failing
results in the corpus none changed, and no line that reads as an error went
missing from the 828 successful ones that did.
