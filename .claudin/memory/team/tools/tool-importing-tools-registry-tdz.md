---
name: tool-importing-tools-registry-tdz
description: A tool module must not statically import the tools registry (src/tools/tools.ts) — startup TDZ crash
type: feedback
---

A tool definition (or any module the tool-registry eagerly loads) must NOT statically import `src/tools/tools.ts` — directly or transitively (e.g. via a heavy engine module that imports `assembleToolPool`, `runAgent`, or `agentToolUtils`).

**Why:** `tools.ts` assembles the registry eagerly and pulls in `AgentTool.tsx`, whose top-level `export const AgentTool = buildTool({...})` reads `outputSchema` during construction, which calls `agentToolResultSchema()` (a `lazySchema` const defined in `agentToolUtils.ts`). If a new static import edge merges `AgentTool.tsx` and `agentToolUtils.ts` into the same bundler chunk in the wrong order, `buildTool` runs before the `const agentToolResultSchema` initializes → `TypeError: agentToolResultSchema is not a function` at startup (import-cycle TDZ). Confirmed 2026-07-06: `AGENT_WORKFLOWS` on crashed, off didn't. `runAgent.ts` already documents avoiding this by taking its tool pool from the caller instead of importing `tools.ts`.

**How to apply:** load the heavy/engine module lazily from inside the tool's `call()` — `const { runWorkflow } = await import('../engine.js')` — never at module top. Repro is bundle-only: `bun run build` then `CLAUDIN_CONFIG_DIR=$(mktemp -d) node dist/cli.mjs -p hi` (a clean `Not logged in · /login` means module init passed). `--version` won't catch it (fast-path skips the registry). Bisect by toggling the feature flag off/on and rebuilding.

**Same family — a schema getter runs at import (fixed 2026-09-26, #257).** `buildTool`'s `{...TOOL_DEFAULTS, ...def}` spread reads the `inputSchema` getter while the tool module loads, before `main()` marks the session interactive. AgentTool decided `run_in_background` there, so every interactive session got the `-p` schema and "background" agents ran inline (25/25 calls sent the field as a string). A field that depends on session state is dropped per request in `toolToAPISchema` (`providers/transport/api.ts`) instead — the comment above AgentTool's schema says why.
