---
name: reads-judged-by-their-path
description: "`S=/x; cat $S/a` is judged as `cat /x/a` by filter, read-only check and permissions; how `$S` can lie"
type: project
scope: tools/BashTool, platform/bash, tools/shared/outputFilter/Bash
impact: functional
paths:
  - "src/platform/bash/shortVariables.ts"
  - "src/tools/BashTool/bashPermissions/decide.ts"
  - "src/tools/BashTool/readsByPath.test.ts"
---

**Decision:** (user, 2026-12-31, `perf/bash-cuts-and-verdicts`) a Bash command that names a directory in a variable of
one or two letters and reads under it is judged with the variable written out (`writeOutShortVariables`): by the read
lane, by `checkReadOnlyConstraints` and by `bashToolHasPermission`. What runs is always the command as sent. The
permission decision takes the text as sent first. It goes by the path only when that asked, when the command only
reads, and when no deny or ask rule holds shell syntax (`$`, `=`, `;`): such a rule may be about the text as sent.

**Why:** Opus 5.6 opens 46% of its Bash commands with a short variable, Sonnet 5.6 38%. `$S` could be anything, so the
output lost its middle, the command went to the auto-mode classifier, and a `Read` rule that denies `/secret` did not
see `S=/secret; cat $S/x`.

**What changes for a teammate:**
- Code that asks what a command reads takes the written-out text. Code that runs or matches a command does not.
- `$S` is not always the value beside it. The first three were ways past the path rules in earlier versions. A review
  found the first, and running both texts in zsh and bash the others:
  - `"$S\⏎x"`, a line continuation after the name: the shell joins the lines and reads `$Sx`, which is empty;
  - a no-break space before `S=`: `\s` in a regex takes it for a blank, the shell does not, and `$S` is empty;
  - `$Sé`: to zsh, a variable of its own;
  - `S=src && ls & cat $S/a`: the `&` takes the assignment to another shell;
  - `$$S`, `$x$S`, `~$S`, `$S{a,b}` (bash expands the brace first), and quotes inside `$(…)`.
- A chain of names that double (`b=$a/$a; c=$b/$b; …`) froze the CLI for 26 s. The written-out text may grow by 10,000
  chars, no more.
- Before widening the rule, run the real shells of `shortVariables.test.ts` and the two hunts of `readsByPath.test.ts`,
  a canary that must not run and a secret that must not print. No table of cases had these.

**Rejected:**
- Writing the text out before everything else. It is shorter, but a rule saved for the exact text stops matching.
- Longer names: 2% of what the model writes, and `PATH`, `IFS` and `GIT_DIR` mean something.

**Evidence:** the 10,606 Bash commands recorded from 12-20 to 12-31, through both versions: 958 newly allowed, none
with a program that writes, runs or fetches, and nothing allowed before is lost. On the final code, 308,000 random
commands around the canary and 77,000 around the secret: none got through. Of 1.2 million random commands the checks
allow 78,000, and run in three shells only two kinds differ from their written-out text: `~+$S` in bash, which the
path check asks about, and `$S>/dev/null` with a digit in `S`. `census1231.json`, 60 breaks, all red.

**Left open:** an ask rule with the exact text of a compound read (`echo a; pwd`) is ignored: the whole-text match
stops only on a deny. Seen on main too.
