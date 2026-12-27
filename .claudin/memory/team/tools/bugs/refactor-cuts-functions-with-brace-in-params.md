---
name: refactor-cuts-functions-with-brace-in-params
description: Refactor symbol moves and Read(symbol=) cut declarations short or took neighbors, in every language; fixed 2026-12-26
type: project
expires: 2027-03-31
paths:
  - "src/tools/shared/codeOutline/clike/scan.ts"
  - "src/tools/shared/codeOutline/docLine.ts"
  - "src/tools/shared/codeOutline/langs/python.ts"
  - "src/tools/RefactorTool/declarations/blocks.ts"
---

**Symptom:** a Refactor `symbol` move wrote part of a declaration and left the rest in the source, or took the statement below it along, and answered success. `Read(symbol=…)` showed the same wrong range. Up to v1.2.10.

**Where:** the outline (`scanSymbols`) decides where a declaration starts and ends; Refactor only cuts what it says.

- The brace languages ended a declaration where its first brace closed: `const ARMS = [{ … }, { … }]` at its first object, a function at an object in its return type, a class at a brace in its header.
- One with no brace of its own ran on to the next declaration, over whatever stood between: a const without a `;`, a Kotlin `fun f() = 1`, a Scala `def`, a C `#define`.
- Python ended a body at a signature closing on its own line (`):` at column 0), and saw a body that is only a docstring as empty.
- A decorator call over several lines (`@router.get(\n…\n)`) stayed behind to decorate the next declaration, in every language.
- `const a = 1, b = 2` moved `b` along unnamed.

**Proof:** the last line of each declaration against a real parser's, over this repo, the Python and Go code on one machine, and public projects:

| Declarations | Parser | Before | After |
|---|---|---|---|
| TypeScript, this repo (38,927) | `oxc-parser` | 81.5% | 99.97% |
| JavaScript, `node_modules` (100,943) | `oxc-parser` | 97.7% | 98.7% |
| Python's stdlib, nested too (88,077) | `ast` | 96.8% | 99.98% |
| Go, the ones listed (172,854) | `go/parser` | 96.5% | 100% |
| C (22,407) and C++ (3,793) | tree-sitter | 82%, 55% | 99.9%, 99.7% |
| Kotlin, top level (4,557) and members (9,611) | tree-sitter | 71%, 87% | 99.3%, 100% |
| Scala, top level (3,958) and members (24,687) | tree-sitter | 78%, 58% | 95.9%, 98.0% |
| Swift (12,061), C# (20,024), Rust (21,188), Java, PHP | tree-sitter | 97 to 100% | 99.9 to 100% |

tree-sitter is no oracle: the mismatches left in Kotlin, Scala, C and C++ that were read are its own errors, on a getter under its property, a refined result type, a macro.

**Status:** fixed on 2026-12-26 (#439). `layoutEnd` in `clike/scan.ts` ends a declaration by its layout: a line belongs to it when it starts inside a bracket or a literal the declaration opened, is indented under it and declares nothing itself, or is joined by an operator. Only the loose `name(` match (a method in TS, Java or C#, a C function) ends by its brace. Where the brackets of a file do not balance, the same rule counts the braces alone. `scripts/migrations/probes/outlineBounds.json` breaks each rule once.

**Corpora miss what review finds:** with good numbers in hand, three rounds of review still broke the rule in some forty ways the corpora barely hold: a decorated declaration right above, `= // note` before the value, `} >&2` after a shell function, `else` at the margin, HTML after a PHP function. Fish was not in them at all, and every function of it lost its `end`: list what `detectLang.ts` maps before calling a rule universal. Write the odd shapes down as tests; a parser over real code only counts the common ones. And a sign means another thing in the next language: a leading `.` carries TypeScript on and starts a command in Bash.

**Left alone:**
- What the outline does not list (`var x;` with no value, a destructured name, `exports.X = …`) is still refused.
- A C function whose return type has a line of its own, and a C++ `template <…>` line, are cut from the name on, as before.
- Scala 3 without braces: a class ends at its header and lists its members beside it, as before. So does a fish function whose body starts with another one.
- A `def` inside a top-level `if` is cut out of it, and a Python body with a `\` continuation at column 0 is cut there, as before.
