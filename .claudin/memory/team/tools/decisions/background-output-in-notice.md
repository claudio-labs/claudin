---
name: background-output-in-notice
description: The notice that a background run ended brings an output of up to 2,000 chars; more Bash filter rows, rtk's rules and a higher cut were measured and left out
type: project
scope: tools/bash/background
impact: functional
paths:
  - "src/agent/tasks/LocalShellTask/LocalShellTask.tsx"
  - "src/tools/BashTool/bashSchemas.ts"
  - "src/tools/WaitForTool/redirect.ts"
---

**Decision:** (user, 2027-01-01) the notice that a background run ended brings its output up to 2,000 characters, and past
that its size. The note after a sleep only names WaitFor. The Bash filter itself stays as #457 left it.

**Why:** the user asked for more commands in the filter, for it saves little beside rtk, and for no change that makes the
model call again. In the 25 days to 2027-01-01 (17,394 Bash results, $3,711 at list price, $350 of it Bash results) what
was left around Bash was calls, not text. The model went for the output after 234 of 869 notices, and 169 of those calls
did nothing else ($14.5). Another 152 only read a log the command wrote for itself.

**What changes for a teammate:**
- What a background run does at its end is in one function, `tellWhenEnded`, whichever of the three ways it went there.
- Text a program printed goes into a notice escaped (`escapeXml`), as a monitor's lines do. The notice reaches the model
  inside a `<system-reminder>`, and `-p` reads its fields by their tags.
- `kind: 'monitor'` brings no output: its lines went out while it ran, or belong in its file (ContainerTool's builds).

**Rejected, over the same 25 days:**

| What | Worth | Why not |
|---|---|---|
| more rows in the progress table | $0.24 | models pipe their runs |
| rtk's rules for searches, diffs and `ls` | $5 to $8 | they cut what was asked for |
| a cut above 15,000 characters, or a page above 30,000 | loses $6 to $12 | the text costs more than the calls |
| path lists with their directory said once | $3.4 | one more rewrite of what was asked for |
| the whole output kept from in front of a `\| tail` (rtk's recall) | 11 calls | too few |

Two independent benchmarks of rtk agree: [JetBrains](https://blog.jetbrains.com/ai/2026/07/rtk-claude-code-token-savings/)
saw 13.8% more turns and a median task 7.6% dearer at low effort, and
[Quesma](https://quesma.com/blog/does-rtk-make-ai-coding-cheaper/) does not recommend it as a general saver.

**How to count "asked again":** compare the steps of two commands, never their first characters. Nearly every command here
begins with the same `S=/private/tmp/…`, and matching 60 characters said the model went back after 71% of the paged results.
By steps it is 47%, in a call of its own in 8 of 148. The wrong figure made a higher cut look like a gain of $4.

**Evidence:** `LocalShellTask.endedOutput.test.ts` (red on `main` first), `backgroundOutput.json` (12 planted breaks), and the
built CLI in `-p` against a scripted model. What it saves is a replay; the same count after a release will say.

Related: [[bash-filter-only-noise]], [[bash-redirects-advisory-dev-tools-deferred]].
