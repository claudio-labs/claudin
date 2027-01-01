---
name: bash-output-noise
description: Since 2026-12-25 successful Bash/Git results drop gh's hint, git's counts and repeated grep paths, by text
type: project
scope: tools/bash/output-filter
impact: functional
paths:
  - "src/tools/shared/outputFilter/Bash/noise.ts"
  - "src/tools/shared/outputFilter/Bash/groupMatchLines.ts"
---

**Decision:** a successful Bash or Git result loses three kinds of text that
tell the model nothing, whatever command printed them: the five bullets `gh`
adds for agents under an open pull request, the counts git redraws
(`Updating files:  12% (34/567)`), and the path grep prints on every match,
which becomes one `--- path ---` header per run of a file. The WaitFor note is no longer given
for a `sleep` inside a loop or any other block.

**Why:** in the 2026-12-07..25 census (8,083 Bash and 1,219 Git calls, 22.8M
chars) 76% of the chars came from a command with a pipe, where no spec acts
([[bash-filter-shape-wontfix]]). A rule that reads the text reaches those.
Replayed over that corpus the three take 532k chars (2.3%), and the notes
140k more. 156 of the 193 WaitFor notes held shell bash refuses
(`"command":"done; …"`), on retry loops that were one call already.

**What changes for a teammate:**
- Text that is noise in any command goes in `noise.ts`, not in a spec. A rule
  there takes only what the output says again, or a text it knows word for
  word. Nothing marks what it took, so a rule that guesses loses data unseen.
- The cut reads the lines as printed, and the grouping comes after it
  (`regroup`). What the cut took, its marker names: `…62 lines omitted… from
  src/a.ts, src/b.ts`, up to 200 files. Keep the text up to `omitted…` as it
  is: the censuses look for it.
- A command that prints a file stays byte for byte, since the model edits
  from it. `modelDirectedRead` says `files` or `matches`, and only `matches`
  is grouped. A search with no `-n` is `files`: a `path:12:` in what it prints
  is the file's own text. Outside the lane, a command with no such search is
  not grouped at all.
- A failing command is untouched by all of it, and the Git tool judges a
  failure on the raw text before any of it runs.
- In a census, WaitFor notes fall about 75% from this date on because loops no
  longer get one, not because the model polls less.

**Rejected:**
- Running `gh` with `CLAUDECODE` empty, which silences the hint. The model ran
  `gh event listen` 26 times, every one after seeing it.
- Keeping only the last draw, as a terminal does (`stripCarriageRewrites` in
  ContainerTool): an error printed between two draws would go with them.
- Dropping a draw the next one repeats with its numbers aside, which the
  branch shipped until its review: it took the rows of a CSV whose lines end in
  `\r` alone, and `shard 1: 3 failed` in front of `shard 2: 0 failed`. The
  exact count takes as much of the corpus.
- Dropping the Git note. The next read goes through Git 52% of the time after
  one, against 26% without.
- Grouping before the cut and sparing the headers. Past 200 of them the plain
  cut takes them all, and the tail of a long search reads as another file's.
- Sparing each file's first match instead: up to 1.7 times the size.
- Grouping listings (`find`, `git ls-files`) by directory: 31k chars, less
  than the code is worth.

**Evidence:** `census1225Output.json` and `census1225Notes.json`
(break-probes, all red); #436, merged 2026-12-25 after v1.2.10. Of the 300 failing
results in the corpus none changed, and no line that reads as an error went
missing from the 793 successful ones that did. Corpus replays cannot show what a
new rule does to a long result, since the recorded text was cut already: run
the search again.

**Widened (user, 2027-01-01, [[bash-filter-only-noise]]):** five more rules, each on text the output says twice: the bars and
columns of a diffstat, the repository in the links of checks that passed, the header of each file's diff, the branches of a
fetch, and blank lines at the start. The header rule is the only one that runs on a diff the model reads, because a hunk's lines are
never at the margin. A diffstat is told from any other table by its total, and a ref is named once only where both names
are the same. A bare `grep -rn X src` is grouped too, now that no spec takes it.
