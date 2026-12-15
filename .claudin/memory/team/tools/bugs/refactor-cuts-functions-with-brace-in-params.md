---
name: refactor-cuts-functions-with-brace-in-params
description: Refactor v1.2.6 symbol moves cut a function whose params hold `{` — fixed on a branch 12-15
type: project
expires: 2027-01-31
paths:
  - "src/tools/shared/codeOutline/clike/scan.ts"
  - "src/tools/RefactorTool/declarations/blocks.ts"
---

**Symptom:** a Refactor `symbol` move of a function whose parameter list contains a `{` writes only the function's first lines to the destination and leaves the rest of its body, headless, in the source. Both files are then broken. Triggers: an object type (`mcp: { clients: … }`), a destructured parameter, or a `= {}` default. The tell is in the preview: that symbol's "N line(s)" is far below its real span. On 2026-12-15, splitting `src/mcp/utils.ts` cut `excludeStalePluginClients` at line 4 of 54. The split was reverted and redone, with that one function moved by hand.

**Where:** the C-like outline scanner (`resolveCLikeBounds`, `src/tools/shared/codeOutline/clike/scan.ts`). It took the first `{` past the name as the body, and a `;` inside a parameter type as the end of a no-body declaration. Every outline consumer saw the short range, not only Refactor.

**Repro:** run `scanSymbols` on a function whose parameter list is `(\n  mcp: {\n    a: string\n  },\n)` followed by a body. It ended the function on the line of the parameter's closing brace. Pinned by `clike/typescript.test.ts` ("an object type in the parameter list is not the body", "a `;` inside a parameter type does not end the declaration") and `RefactorTool/declarations/blocks.test.ts`.

**Status:** fixed on `refactor/arch-slice-ownership` on 2026-12-15 (red `e24cca7b`, fix `4971de42`), for kind `function` only. Methods and consts keep the old reading on purpose: a const's braces inside parentheses are its body (`buildTool({ … })`). Measured over every `.ts/.tsx` under `src/`: 502 function ranges now reach their real end, none shrank, and 13 large consts inside them became landmarks. The fix is not on `main` and not in a release, so the released `claudin` still cuts these functions.

**Until it ships:** before applying a Refactor symbol move, check each symbol's preview line count against its real span. Move any symbol that comes up short by hand. A `claudindev` built from the branch has the fix.
