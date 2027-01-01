---
name: tool-row-drawn-in-two-places
description: A tool row header is drawn in two places (AssistantToolUseMessage, grouped); change both
type: project
---

A tool row's header is rendered in two independent places:

1. `src/agent/ui/messages/AssistantToolUseMessage.tsx` — a standalone row (Agent, a call that
   was refused, a kind left out in `/config` → "Collapse tools", anything that does not group),
   and since 2026-12-25 every call of a collapsed group once it is spelled out: under `verbose`
   and ctrl+o nothing folds, and a click opens the group into these rows
   (`ExpandedGroup` in `src/agent/ui/Message.tsx`). An MCP call reads there as
   `Called server.tool({json})`.
2. A tool's own `renderGroupedToolUse` — the header of 2+ calls of the same tool from one turn
   ("2 background agents launched"): `renderGroupedAgentToolUse` in `src/tools/AgentTool/UI.tsx`
   and `renderGroupedFileEditToolUse` in `src/tools/FileEditTool/UI.tsx`. It gets the icons as
   `options.rowIcons(input)`, which `GroupedToolUseContent.tsx` binds to `getToolRowIcons` with the
   tool and `useNerdFontGlyphs()`, so a grouped renderer needs no hook and no icon import.

**Why:** on 2026-11-24 the Nerd Font tool-row icons (branch `feat/ui-adjustments`) were planned and
wired into (1) only. Unit and render tests were green; the first live ctrl+o check showed
`● Write(…)` / `● Update(…)` with no icon while `● 󰆍 Bash(…)` had one. It took a second round to
add the same `getToolRowIcons` call to the detail of a collapsed group, a third place then: it built
its own header, and had no output for a sub-agent's calls either ([[collapse-standard]] removed it).
On 2026-11-26 the user saw (2): two background agents
still showed a blinking ● where a single Agent row showed the robot. Both grouped headers take
the icons since (#369); the Edit one also has the file-type icon before the path.

**How to apply:** any change to how a tool row's name or args look (icons, colors, a prefix, a
label) goes in both, with a render test for each. Verify under ctrl+o and with 2+ parallel
calls on a live build, not only a single row in the prompt view.
Two smaller callers draw the icon without being a row header: `LiveCallBlock.tsx` (the call an open
group shows, 2026-12-25) and `src/agent/ui/tasks/renderToolActivity.tsx` (background-agent activity).
