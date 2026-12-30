---
name: outline-truth-check-against-parsers
description: Outline bounds checked per language against real parsers — which grammars load, where they err
type: reference
paths:
  - "src/tools/shared/codeOutline/clike/scan.ts"
---

On 2026-12-26 (#439) the outline's last line of each declaration was compared with a real parser's, main against
the branch. The unit tests were green while main had 29% of Kotlin's top-level declarations wrong and 45% of C++'s.
The scripts lived in a scratch folder and were not committed.

**What #439 fixed, by the share of declarations with the right last line.** Up to v1.2.10 a Refactor `symbol` move or a
`Read(symbol=…)` could cut a declaration short or take its neighbour along, and answer success. This repo's TypeScript
went from 81.5 to 99.97%, JavaScript in `node_modules` 97.7 to 98.7%, Python's stdlib 96.8 to 99.98%, Go 96.5 to 100%,
C 82 to 99.9%, C++ 55 to 99.7%, Kotlin's top level 71 to 99.3%, Scala's 78 to 95.9%; Swift, C#, Rust, Java and PHP are at
99.9 to 100%. `scripts/migrations/probes/outlineBounds.json` breaks each rule once. What is still wrong is
[[outline-detection-latent-defects-2026-12-26]].

**Parsers**
- TS and JS: `oxc-parser`, already in `node_modules`. Python: `ast`. Go: `go/parser`.
- Kotlin, Scala, PHP, C#, Java, Swift, Rust, C, C++: `npm pack --ignore-scripts web-tree-sitter@0.22.6
  tree-sitter-wasms@0.1.12` into a scratch folder. That pair loads under Bun with `Parser.init({ locateFile })`.
- Bash: the grammar in that package throws `_ is not a function` on most files. `shfmt --to-json -ln bash`
  (`go install mvdan.cc/sh/v3/cmd/shfmt@v3.8.0`) gives each function's first and last line.
- Fish goes through the Bash scanner too (`detectLang.ts`), and no parser was used for it. A function ends at the first
  `end` at its own indentation; Homebrew's fish completions hold 87 of them.
- Dart, Groovy, GraphQL, Terraform: no grammar there. Compare the symbol tables of both trees and read each difference.

**How:** from the leaf under the symbol's name, climb to the nearest declaration node and compare last rows. A node
that ends at column 0 ends on the line above. Skip nodes with errors. List what main had right and the branch gets
wrong or drops: a percentage alone hides it. Run all of it again after each change to a rule: a fix for one language
often moves another.

**tree-sitter is no oracle.** A getter under a Kotlin property, a `constructor` on its own line, Scala's `} =` after a
refined type and C macros are its errors, not the outline's. Read a sample of each kind of mismatch before changing a rule.

**Samples that showed something:** kotlinx.coroutines (comments inside comments), Spock (tests named by a string,
`def 'adds up'() {`), the Scala 3 compiler (classes without braces), redis with its jemalloc (macros), the GitHub
GraphQL schema, and any pile of shell scripts.

**What samples miss:** with all of them good, four rounds of review by hand found some forty shapes the rules misread,
and a whole language: fish was in no sample, and every function of it lost its `end`. Before trusting the totals, check
that each extension `detectLang.ts` maps is in them. Write the odd shapes down as tests, since real code only counts the
common ones. And a sign means another thing in the next language: a leading `.` carries TypeScript on and starts a
command in Bash.

Related: [[symbol-parser-options-researched]]
