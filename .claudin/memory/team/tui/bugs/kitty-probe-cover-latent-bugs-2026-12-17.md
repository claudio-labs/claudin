---
name: kitty-probe-cover-latent-bugs-2026-12-17
description: Open since 12-17 — MCP null text crashes the render, ESC ESC splits Option+arrow, ESC[[ keys
type: project
paths:
  - src/tools/MCPTool/UI.tsx
  - src/terminal/ink/parse-keypress.ts
---

**Symptom:**
1. An MCP result with a text block whose `text` is `null` or missing crashes the result render.
2. `ESC ESC [A` (Option+arrow, as some terminals send it) arrives as Escape plus a plain Up, with
   `option` never set; `ESC ESC` never becomes a meta Escape.
3. The Cygwin `ESC[[A`–`ESC[[E` keys and PuTTY's `ESC[[5~`/`ESC[[6~` never match: the tokenizer
   splits `ESC[[` first, so `ESC[[A` arrives as a nameless key and Shift+A.

**Where:**
1. `renderToolResultMessage` calls `getContentSizeEstimate` (`src/mcp/mcpValidation.ts:52` →
   `src/agent/context/tokenEstimation.ts:278`, `content.length`) before the null-text guard at
   `src/tools/MCPTool/UI.tsx:114`.
2. `src/terminal/ink/parse-keypress.ts:765, 788-790`.
3. `src/terminal/ink/parse-keypress.ts:358-362, 396-397`.

**Repro:** 1 — render `renderToolResultMessage([{ type: 'text', text: null }], [], { verbose: false })`.
2 and 3 — feed the sequences to `parseMultipleKeypresses` (`parse-keypress.cover.test.ts` has the harness).

**Status:** open, 2026-12-17. None is pinned as current behavior.

**Why not fixed:** found while covering files before the kitty-probe change; the user was asked and
the PR shipped without them.
