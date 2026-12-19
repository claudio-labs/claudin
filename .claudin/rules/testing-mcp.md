---
paths:
  - "src/mcp/**/*.test.ts"
---
# Testing — MCP state between tests (split from testing.md)

## Known full-suite flakes & the typecheck baseline
### Process-global state a test file must put back

- **MCP state that outlives a connection.** The era cache
  (`src/mcp/client/eraCache.ts`) is off under `NODE_ENV=test`; a suite that
  connects either leaves it off or points it at a temp dir with
  `setEraCacheDirForTests`, never at the developer's config home. A suite that
  flips `NODE_ENV` gets the real cache unless it also sets the config dir. The
  fetch memos (`fetchToolsForClient.cache` and its siblings) are keyed by the
  server's NAME, so a suite that connects a real server deletes its entries in
  `afterEach`: two files both naming a server `live` handed the first one's
  tools to the second, which then failed its `list_changed` test.
  A behavior that differs per protocol era gets a test on both eras
  (`src/mcp/__testutils__/eraServers.ts`), and a new server wire quirk is a
  rule in `wireRules.ts`, pinned against a real fixture server.

