---
name: tmux-mouse-click-verification
description: "Drive a TUI check under tmux: mouse clicks, seeded config dir, crafted tool-call resume, mock API, stub model"
type: reference
verified: 2026-12-24
---

For starting, typing into and waiting on the TUI, use `scripts/dev/tui-probe.ts` (2026-11-26,
`ink-tui.md` §13); it takes `--config-dir`, `--fullscreen` and `--env`. What follows is what it
does not do: mouse injection, a mock API, a stub model.

Claudin only captures the mouse in **fullscreen/alt-screen** mode. By default the
REPL runs inline (`tmux display -p '#{mouse_any_flag}'` → 0, `#{alternate_on}` →
0), so `Box onClick`/`onMouseEnter` never fire and any injected click is ignored.

**To verify a clickable/hover tool-result interaction (e.g. apply_patch's
collapsible groups, message-row expand, pills):**

1. Launch with fullscreen forced so mouse tracking turns on:
   `CLAUDIN_NO_FLICKER=1 claudindev` (see `src/terminal/render/fullscreen.ts` —
   `isFullscreenEnvEnabled` / `isMouseTrackingEnabled`). Confirm with
   `tmux -L <sock> display -p -t t '#{mouse_any_flag}'` → should be `1`,
   `#{alternate_on}` → `1`.
2. Find the target row's 1-based pane coordinates with
   `tmux capture-pane -t t -p | cat -n`.
3. Inject an SGR mouse click (button 0) straight into the app's stdin — bypasses
   tmux's own mouse handling, so tmux `mouse` option state doesn't matter:
   `tmux send-keys -t t -l $'\033[<0;COL;ROWM'` (press) then
   `tmux send-keys -t t -l $'\033[<0;COL;ROWm'` (release).
4. `capture-pane` again to see the toggle. Re-inject to confirm it toggles back.

**Why:** mouse-interaction features can't be unit-tested (ink modules are
build-stubbed under `bun test`), and inline-mode captures silently no-op. This is
the only way to confirm the click path end-to-end at runtime.

**Caveats:** keyboard fallback (`ctrl+o` global verbose / expand-all) works in
inline mode and is easier to drive (`send-keys C-o`) — use it to verify the
expanded RENDER; use the SGR injection above only to verify the CLICK toggles
local state. Hover-bold can't be captured statically (mouse isn't held during
capture); it shares the same `Box onMouseEnter` path as the verified click.

## Two capture artifacts that look like regressions (2026-08-06)

Both reproduce **identically on the release baseline**, so A/B every TUI anomaly
against a build of the previous commit before believing it is yours — the
checkout+`bun run build`+relaunch cycle is ~15s and settles the question.

- **`send-keys "<prompt>" Enter` leaves the prompt in the input box** after it
  submits. The submitted turn renders correctly and the buffer keeps a live copy
  — typing appends to it, so it is real input state, not a vacated-cell ghost.
  An artifact of the burst-typed keys, not of the code under test.
- **`send-keys -l '!ls …'` does NOT run local bash — it bills a model turn.**
  The prompt input treats a burst of keys as a paste and escapes the leading
  `!`, so the transcript shows `\!ls …` and the text is submitted as an ordinary
  user message. Confirmed twice on 2026-09-13, each time spending tokens before
  `Escape` cut it off. There is no known `send-keys` form that reaches bash
  mode; to get tool-output rows (`●`, `⎿`) into the transcript cheaply, let the
  model run the command and interrupt as soon as the rows appear.
- **`/help`'s shortcut grid overlaps its middle column**: it renders
  `\⏎ for newlineggle tasks`, two entries written over the same cells. Present
  in shipped v1.1.8.

To inspect what the app actually *emitted* rather than what tmux made of it, run
the launcher under `script -qfc '<cmd>' /tmp/s.raw` inside the session and replay
the raw stream through a VT sim — that is the only way to see a width-drift or
cursor-desync bug, since `capture-pane` renders ambiguous glyphs narrow and so
always shows the model. Worked example in [[ink-autowrap-eats-a-row]].

Cheap surfaces worth driving after a broad refactor, all inline-mode: the trust
dialog, `/status` and its Config/Usage tabs, `tmux resize-window` at 60/100/140
columns (footer pills and separators reflow), and one real tool-using prompt.
**The Session tab renders empty for a fresh session** — that is baseline
behavior, not a break.

## Driving a fixture repo for memory/attachment behavior (2026-09-21)

Anything that depends on a `feature('TEAMMEM')` fold or on the real memdir
resolution (`getAutoMemPath` needs a git root for the project-local path) is
unreachable under `bun test`; the cheap end-to-end check is a throwaway repo:

1. In the session scratchpad, write `src/foo.ts`, `.claudin/memory/MEMORY.md`
   + one private memory with `paths: ["src/**"]`, and
   `.claudin/memory/team/MEMORY.md` + two files under `team/bugs/` with the
   same `paths:`. Run `git init` there (no commit needed).
2. `bun run build`, then
   `tmux new-session -d -s memv2 -x 120 -y 50 -c <fixture> <repo>/bin/claudin`
   — `bin/claudin` is the dev bundle; the released `claudin` on PATH is not.
3. `WaitFor` the trust dialog, `send-keys Enter`, wait for `Try "`; then
   `send-keys -l "Read src/foo.ts with the Read tool, then reply with only the
   word done."` and `send-keys Enter`.
4. `capture-pane -p` shows the two lines under the prompt; `send-keys C-o`
   expands them to per-file `Loaded <path>` rows. `/exit` + Enter ends it.

What it proved on 2026-09-21: `Loaded private memories index (1 entry), team
memories index (2 entries)` then `Loaded 1 memory, 2 team bug memories`, with
the three paths under ctrl+o — the producer → `TeamMem` → category → label
path, which no unit test can drive. The whole round trip is ~20 s and costs
one short model turn.

## Isolated config dir for state-seeded TUI checks (2026-10-10)

When a check needs seeded app state (e.g. a task checklist beside the `/diff`
panel), do not write into `~/.claudin/`. The auto-mode classifier refused
seeding `~/.claudin/tasks/` because it is outside the tree and the user never
named that path. Point the whole config at the scratchpad instead:

1. `<scratch>/cfg/config.json` =
   `{"hasCompletedOnboarding": true, "legacyMigrationSkipped": true, "projects": {"<repo>":
   {"hasTrustDialogAccepted": true}}}`;
   tasks go in `<scratch>/cfg/tasks/<listId>/<n>.json` (TaskSchema: id, subject,
   description, status, blocks, blockedBy, optional activeForm).
2. `tmux new-session -d -s x -x 184 -y 46 -c <repo> "env CLAUDIN_CONFIG_DIR=<scratch>/cfg
   CLAUDIN_TASK_LIST_ID=<listId> CLAUDIN_NO_FLICKER=1 CLAUDIN_DISABLE_RULE_MAP_SYNC=1
   <repo>/bin/claudin"`. 184x46 is the user's terminal; the `/diff` split needs ≥120 cols.
3. **Without `legacyMigrationSkipped`, a machine with `~/.claude` opens on "Copy the
   Claude Code sign-in" with "Copy" preselected, and any scripted Enter takes it.** It
   copied real config into a scratch dir twice on 2026-12-23 and once on 12-24.
   `tui-probe start --config-dir` does not seed the key (12-24), so write `config.json`
   yourself first: it keeps a file that is there. Stop at the first screen you did not
   expect instead of sending the next key.
   "Set up provider" still appears → `Escape`. The REPL then runs
   "Not logged in", which is enough for any UI that needs no model turn.
   `ctrl+t` shows the checklist; `/diff` opens the panel. Zero tokens spent.

Launching from the repo cwd without `CLAUDIN_DISABLE_RULE_MAP_SYNC=1` (the
killswitch named in the startup message) rewrites the counts in
`.claudin/rules/search-strategy.md` at startup ("Navigation map updated") — at
the end of the first turn once [[rule-map-end-of-turn]] lands, so a zero-turn
UI check is then safe without it. That
leaves a tracked-file change in the branch diff, and it shows up in `/diff`'s own
file list during the check.

## Without tmux: `screen` and Bun's PTY (2026-12-24, macOS)

`tui-probe` needs tmux. Where it is missing, macOS ships `/usr/bin/screen` 4.00.03, and Bun 1.3.11 has a
PTY. This drove `/resume` and `claudin -r` end to end:
- **Start:** `Bun.spawn(['/usr/bin/screen', '-U', '-S', name, '<repo>/bin/claudin'], { cwd, env,
  terminal: { cols, rows, data() {} } })`. The PTY gives the size; a detached `screen` stays at 80x24.
- **Keys:** `child.terminal.write('\t')`. Ctrl+A is screen's own prefix, so send `\x01a`.
- **Screen:** `screen -S name -X hardcopy <file>`, then read the file. Non-ASCII comes out as `?`, so
  wait on ASCII text only.
- **Isolation:** a scratch `HOME` hides `~/.claude` and gh's login. `PATH` then needs the real node
  directory, since mise shims resolve through `HOME`. A mock provider needs a profile, its key's last 20
  characters in `customApiKeyResponses.approved`, and `CLAUDIN_ASSUME_FIRST_PARTY_BASE_URL=1`.

## Double presses and seeded sessions through tui-probe (2026-12-08)

- **`tui-probe keys <name> C-c C-c` never fires a double-press binding.** Both keys leave in one
  write, and on the same build the prompt stayed up. Two separate
  `tmux -L claudin-probe send-keys -t <name> C-c` calls 300 ms apart (inside the 800 ms window)
  exited it, for Ctrl+C and for Ctrl+D. Without that, a check of "Ctrl+C twice still quits" reads
  as a false regression. Check for the exit with `tmux -L claudin-probe list-panes`: it reports
  "no server running" once the process is gone.
- **Seeded sessions for `/resume` / `claudin -r`:** write `<uuid>.jsonl` under
  `<cfg>/projects/<sanitizePath(cwd)>/` with one user line, one assistant line (with
  `message.usage`) and a `{"type":"custom-title",…}` entry. The picker lists it with no provider
  configured.
- **A seeded session carrying a tool call (2026-12-12):** this shows how a tool's result renders,
  zero tokens spent. Copy one real assistant entry (keep only its `tool_use` block) and its
  `tool_result` user entry (with `toolUseResult`) from a transcript into a fresh session. Re-link
  `parentUuid` and point the result's `sourceToolAssistantUUID` at the new assistant uuid. Give
  the entries **distinct, increasing timestamps**. Two attempts with one shared timestamp
  resumed as the prompt plus an empty `<synthetic>` assistant row, even under ctrl+o / ctrl+e.
  Launch with `tui-probe start <name> … -- <checkout>/bin/claudin --resume <id>`, then Escape
  the provider screen. The footer shows the copied usage as cost, but no request goes out.
- `capture --lines N` gave only the visible pane for an inline transcript. Starting with
  `--size 184x200` fit a two-file diff block on one screen.
- `keys <name> Space Enter` is also one write. SelectMulti read `" \r"` as one input and did
  neither. Send each key in its own call.
- **A chord is the opposite case (2026-12-15).** `keys <name> C-x Right` is one write, and it
  fired the ctrl+x chords in the `/diff` side panel and in `/explorer`.
  - Do not split a chord across two `keys` calls. Each call waits for idle (at least 1 s), which
    is past the 1 s chord timeout (`CHORD_TIMEOUT_MS`), so the chord would cancel. This part is
    inferred, not run.
  - To check that a chord fired, press it where the plain key does something visibly different.
    On a file row in /explorer, a plain → reopens the file and looks like success. A collapsed
    group with nothing open told them apart: the chord said "Open a file first".

## Driving the subscription limit alerts with a local mock (2026-10-22)

A real quota warning needs real quota spent. The /usage-by-provider round drove the alerts
through a local `Bun.serve` mock instead:
1. Run `env ANTHROPIC_BASE_URL=http://127.0.0.1:<port> NO_PROXY=127.0.0.1,localhost claudindev`
   in tmux from a throwaway cwd, then accept the trust dialog with Enter. The user's real claude.ai
   login still applies, so the subscriber gates in `claudeAiLimits.ts` pass.
2. Have the mock answer `/v1/messages` with a minimal SSE stream and the
   `anthropic-ratelimit-unified-*` headers that `computeNewLimitsFromHeaders` reads. Status
   `allowed_warning` plus a crossed 7d threshold drew the weekly toast and the standing footer
   indicator.
3. Flip a mode file the mock reads to a 429 with `-unified-reset`. That drew the limit-reached
   line and the resume notice.

Two short turns, no real spend: the cost shown came from the mock's own usage numbers.

Side effects and limits:
- It runs on the real `~/.claudin`: `config.json` gained a project entry for the throwaway cwd.
- A Codex profile cannot be mocked this way (see [[codex-0.162-wire-diff]]).
- After a live check in the repo cwd, end with `kill -9 <pane pid>` when that session's cost must
  not be folded into the project totals on exit.

## Driving a model outage (fallback) with a hermetic stub (2026-11-08)

The model-fallback check (#341) needed a primary that keeps failing. A `Bun.serve` stub answered
`/v1/messages` with 529 or 503 for the primary model id and a minimal SSE reply ("fallback ok") for
any other, appending each request's `model` to a log file, so routing is counted rather than inferred:
- `CLAUDIN_CONFIG_DIR=<scratch>/cfg ANTHROPIC_BASE_URL=http://127.0.0.1:<port> claudindev --bare
  --settings '{"apiKeyHelper":"echo sk-ant-stub","fallbackModel":"claude-sonnet-5-5"}' --model
  claude-opus-5-5` — works for `-p` and, under tmux, the REPL. `--bare` keeps auth hermetic (a
  profile apiKey or an apiKeyHelper from `--settings`), so the real login and `~/.claudin` are never
  touched, unlike the 10-22 recipe. A fresh config dir opens a startup picker: `Escape`.
- `CLAUDIN_MAX_RETRIES=1|2` shortens a 5xx-exhaustion run; a run without `fallbackModel` is the control
  (the API error must still surface).
- Expect one `claude-haiku-5-5` request per turn in the log: a side query, not a routing bug.
- `-p` never prints the "Switched to …" warning (headless drops those system messages); read the model
  log, or check the warning in the REPL.
