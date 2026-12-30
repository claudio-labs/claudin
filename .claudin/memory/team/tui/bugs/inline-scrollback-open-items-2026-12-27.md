---
name: inline-scrollback-open-items-2026-12-27
description: "Open after #440: what the inline scrollback can still repeat or lose; tabs unpainted in prompts"
type: project
paths:
  - src/terminal/ink/log-update.ts
  - src/terminal/ink/ink.tsx
  - src/terminal/ink/output.ts
---

**Symptom:** #440 (2026-12-27) stopped the repeated lines an inline session piled up. These cases are left:
1. When a row goes away under a full screen (spinner, tip), the lines it brings back show twice where the
   scrollback meets the screen, until new output arrives.
2. A row that scrolled off and then moves down is printed again where it now is, such as the prompt after a list
   or a dialog taller than the screen. It was so before #440.
3. When something above the screen goes away in the same frame as output arrives, rows are lost (before #440 too),
   and a row that looks just like its neighbour, such as a blank one, can go with them.
4. On a terminal that pulls its scrollback back when it gets taller, a later shrink can erase rows it pulled,
   shell output included (before #440 too).
5. After a resize or a suspend, also one during a visit to `/diff`, the renderer drops what it knew on purpose, so
   the next shrink can repeat a few lines.
6. A tab in the user's own message is a hole in its background. Only the diffs were fixed.

**Where:** 1 to 5: `LogUpdate.scrolledOff` in `src/terminal/ink/log-update.ts`, kept across a visit by
`mainScreenSnapshot` in `ink.tsx`. 6: the tab branch of `src/terminal/ink/output.ts`, which moves to the tab stop
over unstyled cells.

**Repro:** 1 to 5: random sessions on an emulator with a scrollback, the recipe in [[inline-fullreset-per-message]].
Add visits to the alt screen, which that recipe does not name: without them every test passed while one visit to
`/diff` undid most of the fix. 6: send a prompt with a line that starts with two tabs.

**Status:** open, 2026-12-27.

**Why not fixed:** nothing takes a line out of a terminal's scrollback, so 1 and 2 come with keeping the prompt on
the last rows. In 3 to 5 a line too many was preferred to a line lost. 6 is outside what #440 changes.
