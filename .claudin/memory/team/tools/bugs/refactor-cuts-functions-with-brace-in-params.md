---
name: refactor-cuts-functions-with-brace-in-params
description: Refactor v1.2.6 symbol moves cut a function whose params or type params hold `{` (fixed on a branch 12-15), and a const ending in a lone `)` (open)
type: project
expires: 2027-01-31
paths:
  - "src/tools/shared/codeOutline/clike/scan.ts"
  - "src/tools/RefactorTool/declarations/blocks.ts"
---

**Symptom:** a Refactor `symbol` move of a function whose parameter list contains a `{` writes only the function's first lines to the destination and leaves the rest of its body, headless, in the source. Both files are then broken. Triggers: an object type (`mcp: { clients: … }`), a destructured parameter, or a `= {}` default. The tell is in the preview: that symbol's "N line(s)" is far below its real span. On 2026-12-15, splitting `src/mcp/utils.ts` cut `excludeStalePluginClients` at line 4 of 54. The split was reverted and redone, with that one function moved by hand.

**Where:** the C-like outline scanner (`resolveCLikeBounds`, `src/tools/shared/codeOutline/clike/scan.ts`). It took the first `{` past the name as the body, and a `;` inside a parameter type as the end of a no-body declaration. Every outline consumer saw the short range, not only Refactor.

**Repro:** run `scanSymbols` on a function whose parameter list is `(\n  mcp: {\n    a: string\n  },\n)` followed by a body. It ended the function on the line of the parameter's closing brace. Pinned by `clike/typescript.test.ts` ("an object type in the parameter list is not the body", "a `;` inside a parameter type does not end the declaration") and `RefactorTool/declarations/blocks.test.ts`.

**Status:** fixed on `refactor/arch-slice-ownership` on 2026-12-15 (red `e24cca7b`, fix `4971de42`), for kind `function` only. Methods and consts keep the old reading on purpose: a const's braces inside parentheses are its body (`buildTool({ … })`). Measured over every `.ts/.tsx` under `src/`: 502 function ranges now reach their real end, none shrank, and 13 large consts inside them became landmarks. The review round then found the same cut one step earlier, a type parameter's object constraint (`f<T extends { id: string }>(`), fixed the same day (red `095a03c2`, fix `723f570a`; 13 more functions). `outlineSignatureBraces.json` breaks both fixes. Neither is on `main` or in a release, so the released `claudin` still cuts these functions.

**Still open, on consts:** a const whose initializer ends in a lone `)` line ends where its braces close, one line early. Moving `agentToolResultSchema = lazySchema(() =>\n  z.object({ … }),\n)` on 2026-12-15 (`7f574e82`) wrote it without its `)` and left the `)` in the source; repaired by hand. `buildTool({ … })` closes brace and paren on one line, which is why only this trailing-paren shape is cut.

**Until it ships:** before applying a Refactor symbol move, check each symbol's preview line count against its real span. Move any symbol that comes up short by hand. A `claudindev` built from the branch has the fix.
