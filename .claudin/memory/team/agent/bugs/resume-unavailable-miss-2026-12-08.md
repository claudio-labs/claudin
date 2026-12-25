---
name: resume-unavailable-miss-2026-12-08
description: "Open: a resume re-wrote 141k with no wire message changed; server said \"unavailable\" (d2485ab6)"
type: project
verified: 2026-12-24
paths:
  - "src/sessions/resume/chain.ts"
  - "src/providers/shims/claude/streaming.ts"
---

**Symptom:** Mac session d2485ab6, v1.2.4, 2026-12-08T21:18:36Z. The process exited after 21:15:40Z
and a new one resumed it; its first request, 2 min 56 s later, read 14,037 (system + tools) and
wrote 140,883. The `[Cache:]` line said `unnamed`.

**Where:** not found. What the server recorded on that request: `cache_miss_reason: "unavailable"`
(not messages, system, tools or model changed) and 9 `thinking_dropped` with reason
`prefix_binding_mismatch`, at messages 13…33 — every thinking block of the responses after the
fourth. The blocks of the first four responses were kept, and the live process had no drops. So
the divergence starts in wire message 11 after its thinking block, or at 12: tool results with
`plan_mode` and `auto_mode` attachments folded in.

**Repro:** none. Rendering the records through all three resume loaders (the .jsonl path, the
session id, most-recent) gives the same 34 wire messages the live process sent, none differing.

**Ruled out (12-19):** the cwd change (no renderer reads it; dc514d31 resumed across the same move
with a full read); message 0, system and tools (same date; 14,037 is what a fresh session read that
day); `stripSignatureBlocks` (no production caller); clip state (none recorded, retain profile);
saved tool results (no `<persisted-output>`); TTL (176 s gap, 1h writes).

**Seen again:** three more by 2026-12-24, none on a resume: 3bfa7027 (12-17, 276k, after 9 min),
151ae8c8 (12-21, 315k, after 19 min) and 76f72dd4 (12-24, 606k, after 28 min), on Opus 5.5 and 5.6. Each
kept system + tools and wrote every message again, all inside the 1 h TTL. `unavailable` is on no other
rewrite in the 10,447 requests of that Mac, so the resume is not the cause. Two of them came with an effort
change, which a probe cleared ([[census-2026-12-24-mac-sleep-git-reads]]).

**Why not fixed:** cause unknown. Candidate, unproven: the AFK beta header latch
(`streaming.ts`, process-local, not rebuilt on resume) — against it, bbd0ce09 resumed after
mid-session auto mode and read everything. Next step: `CLAUDIN_CACHE_BREAK_DUMP=1` on a resume of a
session that used auto mode and plan mode, then diff the dumped bodies. Found by the 12-18 census
([[census-2026-12-18-linux-mac-cache-rewrites]]).
