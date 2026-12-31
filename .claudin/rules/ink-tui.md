---
paths:
  - "src/terminal/ink/**"
  - "src/native-ts/**"
  - "src/terminal/hooks/useTextInput.ts"
  # The React-Compiler output this rule warns about is no longer in one place:
  # the reorg spread it across each feature's own `ui/` directory. `src/**/ui/**`
  # covers agent/ui, permissions/ui, mcp/ui, providers/ui, memory/ui, vcs/diff/ui,
  # sessions/ui and skills/ui; the two `src/terminal/` entries catch the rest.
  - "src/**/ui/**"
  - "src/terminal/design-system/**"
  - "src/terminal/prompt-input/**"
  # §15: key bindings and the dialogs that own chords.
  - "src/terminal/keybindings/**"
  - "src/terminal/explorer/**"
  # §12: what a command hands onDone renders as markdown.
  - "src/commands/**"
---
# Ink / TUI Renderer — Claudin Development Rules

Claudin ships a **forked Ink** (`src/terminal/ink/`): a grid-based renderer that measures
every node's height from `\n`-line count and paints each row at an absolute
`(x,y)` via `setCellAt`. These constraints follow from that design — verify
file:line against current code before relying on an anchor.

## 1. Grid model: height = newline count, paint = absolute (x,y)

- `measure-text.ts` increments height per `\n` line; `output.ts` does
  `text.split('\n')`, one element per grid row; `render-node-to-output.ts` writes
  at absolute `y`. A node that advances the physical cursor by more rows than its
  measured `\n` count corrupts everything painted after it.

## 2. Inline images are Kitty-only by design — do not "just add" iTerm2/sixel

- `INLINE_IMAGES` renders only where the terminal **answers** the Kitty graphics
  query: `src/terminal/ink/terminalProbe.ts` sends it at startup with XTVERSION,
  the `U=1` feature echo and `CSI 16 t`/`14 t` behind one DA1, and
  `terminal.ts::decideInlineImageProtocol` draws when the terminal answered
  AND (echoed `U=1` OR is kitty/Ghostty, which draw placeholders without
  echoing — ghostty#14843). **WezTerm and Konsole answer but cannot draw
  placeholders** (wezterm#986): a name allowlist put tofu on WezTerm until
  2026-12. Everything else falls back to the `[Image #N]` label.
  `inlineImagesMode: 'enable'` forces it on, `'disable'` also keeps the probe's
  APC queries off the terminal.
- An image **waits for the probe** (`whenTerminalGraphicsProbed`) before
  deciding — a mount-time snapshot missed XTVERSION over SSH. The PNG is drawn
  at the probed cell size (`getCellPixelSize`, re-asked on resize), default
  10×20.
- **Animation is the terminal's job**: `transmitKittyAnimation` sends frames
  with `a=f` and loops them with `a=a`; placeholder cells show the current
  frame, in the scrollback too, with zero Ink repaints (verified on Ghostty
  1.4.0). GIFs (≤60 frames, ≤6 MB) and the banner robot
  (`src/terminal/logo/`) use it. The robot's image is **never deleted** — it
  keeps playing in the scrollback — and has its own random id in the upper
  half of the 24-bit range. Reduced motion sends the first frame only.
- The component path is behind `feature('INLINE_IMAGES')`, false under plain
  `bun test`: the logic lives in ungated modules, and the `*.kitty.test.tsx`
  suites run with `bun test --feature=INLINE_IMAGES <file>`.
- Kitty fits because it uses the **Unicode Placeholder** variant: `stringWidth.ts`
  is patched so each `U+10EEEE` cluster counts as exactly 1 cell → strict
  1-grid-cell : 1-terminal-cell mapping; placeholder rows are real
  `\n`-terminated strings (grid-native).
- iTerm2 OSC 1337 and sixel are **0-width** to `stringWidth` (stripped as ANSI)
  but the terminal advances N rows on paint → Ink reserves 0–1 rows and paints
  following content on top → corruption. Adding them is NOT a small change: it
  needs a new leaf node analogous to `src/terminal/ink/components/RawAnsi.tsx` that
  declares a fixed `rawHeight` AND reconciles the terminal's real cursor advance
  with that height (explicit newline/cursor-down padding). RawAnsi alone doesn't
  solve it — its height contract is still `lines.length`. (User decided to leave
  iTerm2/sixel out, 2026-07-14.)
- Kitty rendering works in the Bun-compiled binary since the sharp-vendoring fix
  (PR #11): `InlineImage.tsx` decodes/resizes via `getImageProcessor()` (sharp),
  which previously failed with no `node_modules` and fell back to the label.
- Render-lifecycle note: on-screen messages do NOT use Ink's real `<Static>`.
  A settled row only skips its render (§17); every message stays a live fiber
  (wrapped in `OffscreenFreeze`), which is why async `setLines` (after sharp
  finishes) paints fine.

## 3. Vacated cells leak stale glyphs — three distinct mechanisms

Damage bounds are computed from cells **written** to the `next` frame, so cells
`prev` had but `next` leaves empty can leak. There are THREE different causes;
fix the right one.

- **(a) Damage-bounds miss (`src/terminal/ink/screen.ts` `diffEach`, model width == terminal
  width).** Row shrinks or a subtree unmounts with no new content reflowing into
  its rectangle → stale glyphs to the right / orphan rows above the status bar.
  Fix: in the same-width path, scan the full screen —
  `diffSameWidth(prev, next, 0, maxWidth, 0, maxHeight, cb)`. Equal rows are
  skipped 32 at a time with one native compare, so the full-screen scan is cheap.
  Regressions live in `src/terminal/ink/screen.test.ts` (shrinking-row + orphan-row).
- **(a2) A header that mounts/unmounts reflows the whole list under it.** Same
  root cause as (a), but the trigger is a layout change rather than a shrink, so
  it gets attributed to the wrong thing. Revealing a search box above a `Select`
  pushes every row down AND moves the wrap point by a column; the reflowed rows
  are repainted incompletely and single glyphs from the previous frame survive
  *inside* words — `/model` rendered `Most cvpibae for complexOworkf` and
  `✔ eNewer version available`, both of which persisted across a second
  `capture-pane`, so it is the cell grid and not a capture artifact. Don't fix
  it in the component's content; keep the header **always mounted** and change
  only its focus styling, which is what `Config.tsx:1972` does and what
  `custom-select/SearchableSelect.tsx` follows. The corruption is a
  *substitution*, not a dropped character, so a frame diff reads as a typo and a
  `toContain` on a word that happens to survive will not catch it.
- **(b) Ambiguous-width drift (`stringWidth` model width ≠ terminal width).** With
  `ambiguousIsNarrow: true`, East-Asian-Ambiguous glyphs (`←→☒☐`) measure width 1
  but some terminals (Ghostty + Nerd Font) render them width 2. When a row is
  **vacated**, `render()` clears it at the model's narrower columns and the
  drifted tail is never overwritten → orphan (the classic "S → / Submit" ghost on
  the AskUserQuestion nav bar). Fix (shipped a6c0dd23): in `LogUpdate.render()`'s
  diff loop, when `removed && added && isEmptyCellAt(next,x,y) &&
  isRowEmptyFrom(next,x,y)`, emit ONE `eraseToEndOfLine()` (CSI K) for the row
  instead of per-cell spaces. Do NOT make the module-scope width const dynamic
  (hot path ~100k calls/frame). Probe method: `logForDebugging` at the top of
  `LogUpdate.render()` dumping per-row `prev`/`next`, then headless-replay the
  captured frames through a minimal VT sim that renders ambiguous glyphs WIDE.

## 4. ScrollBox only clips inside a real alt-screen fullscreen root

- `src/terminal/ink/components/ScrollBox.tsx` relies on viewport culling that engages only
  inside an alt-screen fullscreen root. In inline mode AND main-screen-rewrite
  mode (Ghostty via `shouldUseMainScreenRewrite()`) it renders EVERY child row —
  `height={N}` does not clip. A tall body grows the whole dialog instead of
  scrolling.
- For a bounded scrollable body that works in ALL render modes, window manually on
  **final rendered rows**, not React subtrees: get the exact `string[]` from
  `new ColorDiff(...).render(theme, width, dim)`, `slice(offset, offset+height)`,
  render via `<RawAnsi lines=… width=… />`, and own the scroll offset in state
  (↑/↓/PgUp/PgDn clamped to `rows.length - height`). `DiffPane.renderDiffRows` is
  the working example; keeps highlighting/word-diff, never overflows.

## 5. LegacyRoot is vestigial — assume ConcurrentMode + auto-batching

- react-reconciler 0.34 (React 19) ignores the `LegacyRoot` tag Ink passes at
  `src/terminal/ink/ink.tsx` — roots run in ConcurrentMode (legacy mode compiled out). A
  `useSyncExternalStore` notify + a `setState` in the same task produce **1 render
  / 1 commit**, flushed async — normal auto-batching, NOT two sync commits.
  Unchanged by the 0.34 bump: `FiberRootNode` ignores the `tag` argument it is
  handed and assigns `this.tag = 1` (ConcurrentRoot) unconditionally.
- When reasoning about commit/paint atomicity, assume ConcurrentMode +
  same-task auto-batching + Ink's throttled stdout paint as a second net. Don't
  cite `LegacyRoot` as a sync guarantee; the false premise in
  `render-to-screen.ts`'s comment is unfixed — re-probe before relying on it.

## 6. Some committed `.tsx` are React-Compiler output, not JSX

- At least `src/agent/ui/TokenWarning.tsx` is checked in **already
  React-Compiler-transformed**: `import { c as _c } from 'react-compiler-runtime'`,
  `const $ = _c(13)` fixed-slot cache, `$[i]` bookkeeping,
  `Symbol.for("react.memo_cache_sentinel")` guards — this is the real source, not
  a build artifact. Likely true of other `.tsx` in the slices' own `ui/`
  directories (heaviest in `src/agent/ui/`, `src/permissions/ui/`, `src/mcp/ui/`).
- When hand-editing one, **do not change the `_c(N)` slot count or the `$[index]`
  bookkeeping** or memoization breaks. Prefer edits that ride existing structures:
  add a field to an existing destructure, or change a string/expression inside an
  already-memoized branch. If a change genuinely needs new memoized state, edit
  the pre-compiler source if one exists, or rebuild — never hand-write new `_c`
  slots. (If you must add one memoized value by hand, the safe pattern is: bump
  `_c(N)` by the slot count you add, use the new trailing indices, and gate with
  `if ($[k] !== dep) { v = compute(); $[k] = dep; $[k+1] = v } else { v = $[k+1] }`
  — PR #18 added `stripOutputMarkers` memoization to `BashToolResultMessage.tsx`
  this way, `_c(34)`→`_c(36)`.)
- **Their type errors ARE hand-fixable**, contrary to a claim that stood in
  AGENTS.md for months. The transform strips the annotation off the props
  parameter (`function C(t0)`) but leaves the props type declared a few lines
  above, so annotating `t0` with it clears a whole cluster of `TS7006` at once —
  no `_c` bookkeeping is touched. Count the sites, not the errors: 403 sites
  produced 1,710 errors, and `tsc --noEmit` reached zero this way (#87).

## 7. `useTextInput`'s local mirror only re-syncs on a PROP change

- `src/terminal/hooks/useTextInput.ts` keeps a **local text/cursor mirror**
  (`renderState`/`liveValueRef`/`liveOffsetRef`) so consecutive keystrokes advance
  immediately even before the controlled parent's `value` commits. It re-syncs FROM
  the parent **only when the `value` or `externalOffset` prop actually changes** —
  the `useLayoutEffect` gated by `lastSeenPropsRef` (~L125-138). `setValue` fires
  `onChange` only when the text differs and `onOffsetChange` only when the offset
  differs.
- **Trap:** if the parent's `onChange` *discards* a keystroke (e.g.
  `PromptInput.tsx` consuming the leading `!`/mode char as a mode toggle and
  `return`ing WITHOUT `trackAndSetInput`), the `value` prop stays unchanged. If the
  cursor op for that keystroke also doesn't move the offset, **neither prop changes,
  the mirror never re-syncs, and the discarded char lingers** in the buffer. This is
  exactly what the old mode-entry `cursor.insert('!').left()` did: `.left()` pinned
  the offset at 0, so `onOffsetChange` never fired; the `!` stayed and every
  following char inserted in front of it, pushing it to the tail
  (`git status!` → `unknown option 'branch!'`). Removing `.left()` (PR #18) let the
  offset advance 0→1, firing the re-sync that clears the consumed char.
- **Rule:** when a keystroke is meant to be consumed/discarded at the parent, make
  sure **some prop the mirror watches actually changes** (value or offset) so it
  re-syncs — do not pin the offset. Verify a mode-char change end-to-end
  (`setValue` → parent `onChange`/`onOffsetChange` → prop change → `useLayoutEffect`
  re-sync), not just the local cursor math.

## 8. A dialog cannot claim PgUp/PgDn — `scroll:page*` is always consumed

- `resolver.ts:45` only resolves a binding whose **context is active**, so
  `pageup`/`pagedown` (bound in the `Scroll` context, `defaultBindings.ts:209`)
  only dispatch while `ScrollKeybindingHandler` is mounted — and its
  `scroll:pageUp`/`scroll:pageDown` handlers (`ScrollKeybindingHandler.tsx:448-463`)
  **always consume**. Its `scroll:lineUp/lineDown` (`:474`) deliberately returns
  `false` when the ScrollBox content fits, which is the ONLY reason a wheel event
  reaches a child list (e.g. Settings Config's paginated slice). Page keys have no
  such bail, and the REPL handler mounts before any modal, so a
  `context: 'Settings'` handler for `scroll:page*` is dead code — it registers,
  typechecks, builds, and never fires.
- Don't "fix" it by adding the fits→`false` bail to the page handlers: with a long
  transcript the REPL scrollbox does NOT fit, so the key would scroll the
  transcript behind the modal instead of acting on the dialog — behavior that
  changes with session length. Handle the key in the dialog's own `onKeyDown`
  instead (that path dispatches independently of keybinding consumption, see the
  j/k carve-out in `Settings/Config.tsx`), with keys nothing else claims —
  `[`/`]` is the in-repo precedent (`diff:previousSource/nextSource`).
- Verify keyboard wiring in a real terminal, not by reading the registration.
  `Usage.tsx:741-742` still registers `scroll:page*` the dead way.

## 9. Since chalk 6, a numeric `FORCE_COLOR` pins the level instead of raising it

- chalk 6.0.0 (bumped 2026-07-27, #42) made `envForceColor` return **early with
  the exact level** for a numeric value, so terminal detection no longer runs.
  Measured: `FORCE_COLOR=1 COLORTERM=truecolor` → level **3** on chalk 5.6.2,
  level **1** on 6.0.0. `FORCE_COLOR=true` (and empty) still only enables color
  and lets detection pick the level, so that is the value to suggest when someone
  wants "force color, keep truecolor".
- **How to apply:** a report of a washed-out / 16-color TUI that only reproduces
  in one shell or in CI is most likely `FORCE_COLOR=1` in the environment, not a
  theme or renderer bug. Check `chalk.level` before touching `colorize.ts`.
  Our own writes are unaffected — `RunTestsTool/run.ts` unsets `FORCE_COLOR` for
  the child (and sets `NO_COLOR=1`), and the profile scripts pass `3`, which
  means the same thing in either version.
- Don't re-raise the level in `src/terminal/ink/colorize.ts` to restore the old behavior:
  the level-2→3 (vscode) and >2→2 (tmux) fixups there correct a *detection* miss,
  whereas a numeric `FORCE_COLOR` is an explicit user request that chalk now
  honors literally. Overriding it would make the env var unable to select 16-color
  output at all.

## 10. One logical line = one `<Text>`; siblings in a row Box become columns

- A `<Box flexDirection="row">` lays each `<Text>` child out as its own flex
  item with its own width, and wrapping happens **inside** that item. Splitting a
  status line into sibling `<Text>`s to escape a parent style therefore does not
  produce one flowing line — it produces columns that wrap independently. Splitting
  the collapsed-group badge in `CollapsedReadSearchContent.tsx` to keep its `+42 −7`
  out of a `dimColor` wrapper rendered as
  `… read 3  +42 − (ctrl+o to` / `files                    expand)` — the tail of
  each column continuing on the next row.
- The escape was unnecessary: `dimColor` on a parent `<Text>` **composes with** a
  child's `color` instead of replacing it. This fork does not wrap ANSI strings —
  `squash-text-nodes.ts:24-26` merges a style *object* per segment
  (`{...inheritedStyles, ...node.textStyles}`), so a child's `color` wins on the
  `color` key while the parent's `dim` survives untouched. Nesting
  `<Text color="diffAddedWord">` inside a dim parent reads as dim green, which is
  what a finished row should look like anyway. Keep the line in one `<Text>` and
  let the nesting do the styling.
- **A `<Box>` with no `flexDirection` is a row** (`Box.tsx:103`), so this bites
  without a `flexDirection="row"` anywhere in sight. The same file hit it twice:
  once on the badge, and once on the per-file `⎿` rows, where an inner
  `<Box flexGrow={1}>` held the path in one `<Text>` and `+28 −4` in another.
- Only a width that forces a wrap can tell the two shapes apart, and a test at the
  default 80 columns often cannot: the split `⎿` row rendered **identically** at 80
  and 34 columns, and only started eating the path at 26 (`M /repo/one.t  +28 −4`).
  Sweep two or three widths — `renderToString(node, columns)`
  (`src/terminal/render/staticRender.tsx`) takes one.
- This is invisible to a code review and to a unit test that only asserts
  `toContain`, because the words are all still present — just interleaved across
  rows. Assert **contiguity and order** of the fragments over the
  whitespace-flattened output (`expectInOrder` in
  `CollapsedReadSearchContent.test.tsx`): a bare `toContain('+28')` passes on the
  mangled render, `'M /repo/one.ts'` does not.

## 11. A reconciler bump can turn a discarded host-config read into a real call

- `react-reconciler`'s built file touches every host-config property it knows
  about, but the ones it does not yet use appear as a bare discarded statement
  (`$$$config.suspendOnActiveViewTransition;`) while the ones it does are
  destructured into a local (`name = $$$config.name`). A bump can move a property
  from the first form to the second **without adding a property**, so diffing the
  *set* of `$$$config.*` names across two versions answers "no new requirements"
  and is wrong. 0.33 → 0.34 added 5 names and promoted **14** existing ones.
- Diff the two forms instead, over `cjs/react-reconciler.development.js`: bare
  `$$$config.X;` statements versus `name = $$$config.X` bindings. Then read the
  GATE at each newly bound call site rather than stubbing all of them — only
  `suspendOnActiveViewTransition` was reachable in 0.34, from
  `completeRootWhenReady` on any commit whose lanes are all
  transition/retry/deferred (`(lanes & 0x14000000) === lanes`, no
  `<ViewTransition>` needed). The rest need a ViewTransition fiber (tag 30) or a
  ref on a `<Fragment>` (React 19.3 Fragment Refs), and this tree has neither.
- Since `@types/react-reconciler` 0.33.1 the members 0.34 binds unconditionally
  (`suspendOnActiveViewTransition`, `maySuspendCommitOnUpdate`, `bindToConsole`,
  the devtools fields …) are declared **required**, so `tsc` catches those. The
  ViewTransition / Fragment-ref surface (`applyViewTransitionName`,
  `startViewTransition`, `createFragmentInstance` …) is declared **optional**
  since 0.34.0: a missing one passes `tsc` and `bun run build` and ships as a runtime
  `TypeError: X is not a function` thrown inside `completeRootWhenReady`. What
  caught it was `Stats.test.tsx` driving real keypresses — a test that only renders never reaches a transition-lane commit,
  so scope the post-bump check to the suites that press keys.

## 12. A command's result text is markdown — a bare `<word>` vanishes

- The string a command passes to `onDone` (and a `local` command's `text`
  result) is rendered through `<Markdown>`
  (`src/agent/ui/messages/UserLocalCommandOutputMessage.tsx`), `display:
  'system'` included. Markdown reads `<directive>` as an inline HTML tag and
  drops it, so `Usage: /fork <directive>` showed as `Usage: /fork` on screen
  while every `toContain` on the string passed.
- Escape the angle brackets the way Claude Code does — `'Usage: /fork
  \\<directive\\>'` in the source (`src/commands/fork/fork.ts`) — and do not
  "clean up" the backslashes. Only a real terminal shows the difference: verify
  a usage line under tmux, not by asserting on the string.

## 13. Live-check a TUI change with `scripts/dev/tui-probe.ts`, one call per step

- `bun run build`, then `bun scripts/dev/tui-probe.ts start <name> --cwd <dir>
  [--config-dir <scratch>/cfg] [--fullscreen]`; `send <name> "<prompt>"`,
  `keys <name> C-o`, `capture <name> --ansi`, `stop <name>`. `start`, `send` and
  `keys` wait until the TUI is idle (the footer's `esc to interrupt` gone, the
  pane still for a second) and print the pane, so no `sleep` and no second
  capture. It runs on its own tmux server (`-L claudin-probe`).
- Before it, one session spent 113 calls on new-session / sleep / capture-pane
  rounds (2026-11-24), and an `until` written to wait for a turn matched the
  prompt it had just typed, echoed in the pane. `send` gives the turn 3 s to
  start before idle or `--until` counts.
- The mouse, a mock API and seeded state are still recipes, not flags: team
  memory `tmux-mouse-click-verification`.
- `keys <name> C-c C-c` is ONE `tmux send-keys`, so the app reads both keys in
  one chunk: two Ctrl+C arrive as the text `\x03\x03` and land in a search box
  instead of firing a double press. A double press needs two sends inside the
  800 ms window (`DOUBLE_PRESS_TIMEOUT_MS`): `tmux -L claudin-probe send-keys -t
  <name> C-c && sleep 0.3 && tmux -L claudin-probe send-keys -t <name> C-c`. The
  unit-test twin: `createRoot` defaults to `exitOnCtrlC: true`, so Ink eats `\x03`
  before any component sees it. Together they produced a false "Ctrl+C does not
  close /resume" bug report on 2026-12-08.
- `send` presses Enter, and Enter runs the preselected suggestion. One is
  preselected only when the typed name points at a command (a prefix, a part,
  an alias, a typo); for a name no command has, Enter now answers `Unknown
  skill: <name>`. Until 2026-12-15 it ran the first description match: checking
  that the deleted `/session` was gone ran the bundled `/refresh-rules` skill.
  To read the suggestion list itself, type without Enter (`tmux -L
  claudin-probe send-keys -t <name> -l '/session'`).

## 14. usehooks-ts' "layout" effects are `useEffect` in a terminal

- `usehooks-ts` picks `useIsomorphicLayoutEffect` as
  `typeof window !== "undefined" ? useLayoutEffect : useEffect`, and a terminal
  has no `window`. So `useEventCallback`, `useInterval` and `useDebounceCallback`
  save their callback in a **passive** effect. Between a commit and its passive
  effects, they still call the function from the render before.
- A commit driven by a key flushes its passive effects before it returns, so the
  gap only opens after a render from an async continuation (a `setState` after an
  `await`). The bug then shows only when a stdin read lands inside that gap, which
  is what happens under CI load. Until 2026-12-09 `use-input.ts` read its handler
  through `useEventCallback`. On /resume, a Delete pressed right after a delete
  reopened the confirmation for the row that was just removed, and the release
  run timed out on it: 24 of 64 runs failed under 16-way load, and 0 after the fix.
- When a stable callback must see the latest render, sync its ref yourself in a
  `useLayoutEffect`, as `use-input.ts` now does. To pin it, send the event from a
  later sibling's layout effect, which runs inside the gap
  (`use-input.test.tsx`). A stress run alone does not prove the fix.

## 15. A binding has to reach a Mac, and a chord has to reach its dialog

- macOS takes ctrl+←/→/↑/↓ for Spaces and Mission Control by default, so the
  terminal never sees them. Option types a character (π for option+p) unless the
  terminal sends it as Meta.
  - A focus key bound to a ctrl+arrow needs a `ctrl+x <arrow>` chord beside it
    (`defaultBindings.ts`).
  - Its hint goes through `focusKeyHint`, which names the chord on macOS.
  - A hint that shows a binding goes through `getBindingDisplayText`, which
    calls the alt/meta modifier `option` on macOS.
- A dialog's raw `useInput` never sees ctrl+x.
  - `useCancelRequest` keeps `Chat` handlers registered under every dialog, so
    the `ChordInterceptor` takes ctrl+x as the start of a Chat chord. The second
    key then resolves against the Chat bindings: → became `chat:focusPanel` in
    /explorer.
  - A chord that a dialog owns has to be a registry action. Its context block
    must come after Chat, because the later block wins a tie
    (`explorer:focusEditor`, 2026-12-15).

## 16. The suite runs on Bun and the app on Node: a length that passes there crashes here

- `rows.push(...lines)` hands every row to one call as an argument. Node takes
  about 100,000 before `Maximum call stack size exceeded`, and Bun several times
  more. So `bun test` was green while pressing `a` in /diff on a changed file of
  200,000 lines closed the app (#444). Loop over an array whose length a file
  decides; never spread it into a call.
- Measure a cost or a limit where the app runs: `bun build <file>.ts
  --target=node --outfile=<scratch>/x.mjs` and then `node`, or the built CLI.

## 17. A frame costs what changed, not what is on screen

Inline, 200 to 250 rows stay mounted, and every message and spinner tick used to
walk all of them. Each rule below ends one of those walks. Breaking one brings the
cost back, or draws something stale, and most suites stay green either way.

- **A row on screen is drawn again only if it can still change.** `MessageRow`'s
  memo compares `message` by identity and asks `isSettled`: calls answered, no
  hook or agent left running, group closed. So:
  - what builds a message out of others (`applyGrouping`, the `collapse*` passes)
    returns the same object for the same items, through `memoizeByItems`;
  - a new thing a row reads (a prop, a lookup) needs its line in
    `areMessageRowPropsEqual` or in `isSettled`. `Messages.redraw.test.tsx`
    compares each row with one drawn from scratch.
- **What changes above the viewport waits there.** `OffscreenFreeze` keeps the row as
  it was drawn, and draws the last change when a layout brings it back. Nothing else
  would, so what draws by `isVisible` needs `whenVisible` too, as `Ratchet` has. A test
  that calls `root.render` at every step cannot see this: it renews the terminal size,
  and with it every row. Set state inside the root, as the app does.
- **`normalizeMessagesForDisplay` is for drawing only.** It keeps a message's
  parts, and the stream writes `usage` and `stop_reason` into the message later.
- **Layout:** code that writes a child's layout sets `_roundGen` on its parent, or
  the child keeps a fraction of a cell (`yoga-layout/index.round.test.ts`).
- **Overlays:** a node keeps the list of its absolute descendants, and `markDirty`
  drops it. A change to children or style that skips `markDirty` leaves it stale.
- **Screens are compared as bytes** (`sameRows`). A new per-cell or per-row array on
  `Screen` has to join it, or a change there never reaches the terminal.
- **An ambient animation runs at `AMBIENT_ANIMATION_MS`**, not at every tick, and
  steps by the time elapsed. A step per frame changes speed with the frame rate.
  `useAnimationFrame` counts from the start of the shared clock, so two of one
  interval draw in one frame; counted from each mount, they would cost two.
- Measure with `scripts/bench/perf/transcript-frame-bench.tsx`. A frame has to cost
  the same at 50 tools and at 1,000.
