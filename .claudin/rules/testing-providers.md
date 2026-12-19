---
paths:
  - "src/providers/**/*.test.ts"
  - "src/agent/context/**/*.test.ts"
  - "src/platform/headless/transports/**/*.test.ts"
---
# Testing — provider, context and transport tests (split from testing.md)
## Provider Tests — Special Rules

Any change to `src/providers/*` or `src/agent/context/*` must run `test:provider` —
those are the two trees the script actually covers (see `package.json`):

```typescript
// src/providers/presets/myFeature.test.ts
import { describe, expect, test } from 'bun:test'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'

test('resolves provider from config', () => {
  // Use real config resolution, not mocked provider
  const provider = tryGetActiveProvider()
  expect(provider).toBeDefined()
})
```

**Never mock `tryGetActiveProvider()` in provider tests** — that defeats the purpose. Mock the config source instead.

### Provider-private block state goes through the whole render

A field a shim keeps on an Anthropic block for its own wire (Gemini's `extra_content`,
the Codex `codex` item state) breaks in two places no shim-only test reaches:

- `normalizeMessagesForAPI` rebuilds every `tool_use` from its standard fields
  (`src/agent/messages/normalize.ts`). A new field needs a carve-out beside the two that
  exist, or it is gone before the shim sees it: the Codex replay sent 0 of 10 calls under
  the backend's id until a live capture caught it.
- A redaction that runs after `normalizeMessagesForAPI` comes after its whitespace filter,
  so removing a block can leave a turn of blank text the Anthropic API rejects;
  `renderMessagesForAPI` re-runs the filter after `stripCodexItems`.

Pin both by rendering a history that carries the field through `renderMessagesForAPI`,
under the provider that keeps it and under one that must not see it
(`src/providers/shims/claude/renderMessages.test.ts`).

A live provider-switch check against a local mock: an Anthropic profile's `baseUrl` is not
what the SDK calls. Set `ANTHROPIC_BASE_URL` to the mock and run `claudindev --bare` (which
reads the profile's `apiKey`), or the request reaches the real API.

## Mocking — Boundary Only

### A branch that only runs on Node is tested under node

`bin/claudin` runs on Node; `bun test` runs everything on Bun, so a
`typeof Bun === 'undefined'` branch never executes there, and no stand-in
inside Bun replaces it for WebSockets: the name `ws` resolves to Bun's own shim
(it calls send callbacks but emits neither `upgrade` nor
`unexpected-response`), and the real package fails inside Bun ("Unexpected
server response: 101"). Until 2026-10-17 every Node WebSocket branch in the
tree was untested, and one had been dead for a whole `ws` major
(`ws.upgradeReq`, gone in ws 8: the headless transport never replayed its
buffer on Node).

- Bundle a driver with the CLI — `bun build <driver.ts> --target=node
  --outdir <tmp>` from `Bun.spawnSync([process.execPath, 'build', …])` — run it
  with `node`, and assert on the JSON line it prints. In-process `Bun.build`
  under `bun test` fails to resolve some `src/…` aliases the CLI resolves.
- Worked examples: `src/providers/transport/webSocket.node.test.ts` (the
  opener's Node branch against a real `WebSocketServer`) and
  `src/platform/headless/transports/WebSocketTransport.node.test.ts`.
- Bun's coverage does not count lines that ran in the subprocess; the node test
  is the proof for that branch, not the percentage.
- New WebSocket code goes through `openWebSocket`
  (`src/providers/transport/webSocket.ts`): the split is tested there once,
  and a caller that only hands over handlers is testable on Bun.

