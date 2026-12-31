---
name: bun-1-5-0-trim
description: "Bun 1.5.0 with compile.trim since 2026-12-31: why, what it changed for us, and AOT left for after 1.5.1"
type: project
scope: build, tests, native binaries
impact: structural
paths:
  - ".bun-version"
  - "scripts/build/build.ts"
---

**Decision:** Bun 1.5.0, named in `.bun-version` and nowhere else, and binaries compiled with `compile.trim`. Not AOT,
yet. Same branch as [[long-conversation-rendering]].

**Why:**
- On the same source, a conversation of 300 tools went from 8.0 s on 1.3.11 to 4.8 s, and its peak memory from 648 to
  439 MB (macOS arm64, 2026-12-31).
- 1.3.11 could hang a `spawnSync` for good (oven-sh/bun#34069), which left CI jobs running for over an hour, and its
  fake timers stopped the event loop ([[websocket-sites-latent-bugs]]).
- `trim` leaves out the `bun` command line. Without it the download would have grown from 71 to 95 MB; with it, 58.

**What changes for a teammate:**
- Work here needs Bun 1.5.0. An older one ignores `--isolate` without saying so, and tests then fail on each other.
- Mocks no longer cross files, so `bun run test` isolates every file. A bare `bun test` on many files fails about 130.
- `@types/bun` goes up with `.bun-version`, by hand. A test holds the two together, and Dependabot skips it.
- WebSocket codes changed in 1.4.4: 1006 when the server's answer is no WebSocket (was 1002), 1005 for a close with no
  code (was 1000). `openWebSocket` gives callers the old ones, so open every socket through it.
- Two changes are left as they come, because Node's `ws` already did the same. A server's own 1001 arrives as 1001
  (1.3.11 said 1000). A server that does not send back the subprotocol asked for is refused, and Claudin asks an MCP
  server over `ws` for `mcp`.
- A child that ends without reading its input now raises EPIPE on `child.stdin` when that is closed, even for a few bytes
  (1.3.11 never did, Node only for a big input). Unheard, it is an uncaught exception, so give a stdin you `end` with
  data an `error` listener. It showed once in CI, on a loaded runner, and not on a Mac.
- What `trim` left out throws `ERR_FEATURE_REMOVED`, and only the executable shows it: `bun run smoke:binary`.

**Rejected:**
- **AOT in the same round.** It cuts memory by more than half again (439 to 196 MB) and compiled 12 times out of 12
  here. But it cannot compile for another platform, and the Intel Mac binary is built on an ARM one; and a random abort
  in the build is fixed only after 1.5.0 (oven-sh/bun#51275). It gets a PR of its own once 1.5.1 is out, with Vertex
  and Foundry tried on it.
- **1.4.5.** Slower (5.7 s, 457 MB). It is the way back if 1.5.0 turns out bad on a platform.

**Evidence:** 66 runtime features called inside a trimmed binary, none missing. The smoke lanes run the vendored
ripgrep and sharp too. Two crashes to watch: oven-sh/bun#51941 (another terminal agent, Windows) and oven-sh/bun#51375
(1.4.4, Linux).
