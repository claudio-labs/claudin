---
name: media-cap-strip-not-batched
description: Past 100 media items each new image strips one old one, unbatched, as Claude Code does (user, 10-15)
type: project
scope: src/agent/compact, src/providers/shims/claude
impact: rejected
---

**Decision:** (user, 2026-10-15) past the API's 100-media cap, each new image drops the oldest one
and rewrites the cached prefix from there, one rewrite per image. It is announced on the `[Cache:]`
line as `media cap (N oldest dropped)`.

**Why:** it is what Claude Code does. Dropping in batches of 10 would have cost ~$26 instead of ~$100
on the session that showed it (81744358, a playwright run with 230 calls after its 101st image).

**What changes for a teammate:** a screenshot-heavy session past 100 images shows a run of large
rewrites. That is this, not a cache bug. The bug around it is fixed: the frontier used to wait for
stubs that images never get, and billed ~470k tokens uncached per call. The rule that keeps it fixed
is in `.claudin/rules/cache-relief.md` §5, the history in `docs/tech/cache/clip-frontier-breakpoint.md`.

**Rejected:** batching the strip.

**Evidence:** branch `fix/cache-image-frontier` (#302); the 10-16..19 window billed $0.03 of uncached
input, down from $234.
