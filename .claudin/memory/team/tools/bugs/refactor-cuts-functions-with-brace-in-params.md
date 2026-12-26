---
name: refactor-cuts-functions-with-brace-in-params
description: Refactor symbol moves and Read(symbol=) cut declarations short or took neighbors; fixed 2026-12-26
type: project
expires: 2027-03-31
paths:
  - "src/tools/shared/codeOutline/clike/scan.ts"
  - "src/tools/shared/codeOutline/langs/python.ts"
  - "src/tools/RefactorTool/declarations/blocks.ts"
---

**Symptom:** a Refactor `symbol` move wrote part of a declaration and left the rest in the source, or took the statement below it along, and answered success. `Read(symbol=…)` showed the same wrong range. Up to v1.2.10.

**Where:** the outline (`scanSymbols`) decides where a declaration starts and ends; Refactor only cuts what it says.

- TS and JS ended a declaration where its first brace closed: `const ARMS = [{ … }, { … }]` at its first object, a function at an object in its return type, `lazySchema(() =>\n  z.object(…),\n)` before the lone `)`. Without a `;`, a const ran on to the next declaration, over a `describe(…)`.
- Python ended a body at a signature closing on its own line (`):` at column 0), and saw a body that is only a docstring as empty.
- A decorator call over several lines (`@router.get(\n…\n)`) stayed behind to decorate the next declaration, in every language.
- `const a = 1, b = 2` moved `b` along unnamed.

**Repro and proof:** compared with real parsers (`oxc-parser`, Python's `ast`), declarations cut right:

| Corpus | Declarations | Before | After |
|---|---|---|---|
| this repo, TS | 38,927 | 31,719 (1,705 wrong, 5,412 refused) | 38,912 |
| a FastAPI codebase, top level | 18,066 | 16,521 | 18,066 |
| Python's stdlib, nested ones too | 88,077 | 85,219 | 88,056 |
| `node_modules`, JS | 100,943 | 98,664 | 99,614 |
| `node_modules`, TS | 10,064 | 9,665 | 10,045 |

**Status:** fixed on 2026-12-26. TS and JS end by layout (`layoutEnd`): a line belongs to the declaration when it starts inside a bracket or a literal the declaration opened, is indented under it and declares nothing itself, or is joined by an operator. The rule reads indentation, so it needs formatted code; a file whose brackets do not balance falls back to the brace rule. `scripts/migrations/probes/outlineBounds.json` breaks each rule once.

**Corpora miss what review finds:** with these numbers in hand, a review still broke the first version in eight ways the corpora barely hold: a decorated declaration right above, `= // note` before the value, a declaration indented under another, a stray bracket in an f-string. Write the odd shapes down as tests; a parser over real code only counts the common ones.

**Left alone:** what the outline does not list (`var x;` with no value, a destructured name, `exports.X = …`) is still refused. A `def` inside a top-level `if` is cut out of it, and a Python body with a `\` continuation at column 0 is cut there, as before. A regex literal that opens a line after a `}` still reads as a division; when that unbalances the file's brackets, the brace rule decides, as before.
