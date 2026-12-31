---
name: long-conversation-rendering
description: "Long conversations: a settled row skips its draw, screens compare as bytes, animations at ~21 fps (12-31)"
type: project
scope: transcript rows, Ink renderer, spinner
impact: functional
paths:
  - "src/agent/ui/MessageRow.tsx"
  - "src/terminal/ink/screen.ts"
  - "src/native-ts/yoga-layout/index.ts"
---

**Decision:** a frame, and a message that arrives, cost what they change and not what is on screen. The rules that keep it
so are in `.claudin/rules/ink-tui.md` §17. Same branch as [[bun-1-5-0-trim]].

**Why:** the compiled binary on the user's setup (Ghostty, inline) after 300 tools, against a fake model, medians of 3
runs on an Apple M5, 2026-12-31. About half of the gain in time and memory comes from Bun 1.5.0:

| | `46ef7e2b` | after |
|---|---|---|
| 300 tools in a row | 13.0 s | 5.7 s |
| waiting for the model | 20% of a core | 4% |
| a tool running | 27% | 4% |
| text streaming | 39% | 8% |
| a key while text streams, to the screen | 14.1 ms | 3.0 ms |
| peak memory | 719 MB | 470 MB |

Fullscreen gains the same: 11.1 to 4.8 s, 33% to 9% while text streams, 675 to 425 MB. Other work ran on the machine, and
the peak moves with it: 403 to 488 MB over 8 runs of one binary. Compare two builds in turns, five runs each.

What the time went to: every message made new objects for the whole transcript, so all ~220 rows were drawn again and
every Bash command parsed again; every frame rounded the layout of every node, looked for overlays under every row, and
compared the screens cell by cell up to three times.

**What changes for a teammate:**
- The spinner and the tool icon redraw at ~21 fps and streamed text at ~30 updates a second. The user chose both.
- `Message` has no `isStatic` any more: the row's own memo decides (`isSettled` in `MessageRow.tsx`). `StaticMessage` is
  for what is not a row of the transcript.
- Two bugs went with it: "Loaded *file*" that never turned into "Loaded N rules", and MCP calls that stayed invisible
  after `/resume` when their server connected late.

**Rejected:**
- **A cache in `normalizeMessages` itself.** The stream writes `usage` and `stop_reason` into a message after it arrived,
  and the SDK output reads them. Only the transcript uses the cached `normalizeMessagesForDisplay`.
- **A bench with 2,000 rows mounted.** The app never mounts more than 250 (`sliceAnchor.ts`), so it measured a gain nobody
  gets. `transcript-frame-bench.tsx` mounts `<Messages>` as the REPL does.
- **Skipping frames for everything.** Typing and scrolling keep the full rate; only what moves by itself slows down.

**Evidence:** random sessions drawn step by step against the same ones drawn from scratch, in prompt, verbose and ctrl+o:
2,343 steps, 0 where `main` was right and the branch wrong, 844 the other way round. 24 real sessions: 0 and 18. The two
renderers fed the same 120,000 random frames wrote the same bytes, and the two layouts agreed over 160,000 random passes.
Those sessions had 2,000 terminal rows, so no row ever left the screen, and a review found what they could not: a call
that ended behind a dialog said "Running" for good. On 24 rows, with dialogs: 1,521 steps, 103 wrong only on the branch
before the fix, 0 after it, and 476 wrong only on `main`.
`probes/tuiLongConversations.json` breaks each rule once. An older defect found on the way is
[[side-margin-measured-too-wide]].
