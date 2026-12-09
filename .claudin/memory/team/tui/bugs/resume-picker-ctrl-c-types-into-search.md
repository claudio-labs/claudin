---
name: resume-picker-ctrl-c-types-into-search
description: In the /resume session list, Ctrl+C does not close it — live it lands in the search box as an invisible char ("No sessions match"); same on main per a harness A/B (2026-12-08), root cause not traced, not fixed; since the Ctrl+D delete only Esc closes the list
type: project
paths:
  - "src/sessions/ui/SessionsScreen.tsx"
---

`SessionsScreen` registers `useExitOnCtrlCDWithKeybindings(onCancel, …)`, so Ctrl+C pressed twice
should close the list. It does not. Live (`scripts/dev/tui-probe.ts`, `keys C-c`), the list
switches to search with an invisible query and shows "No sessions match.". In the
`SessionsScreen.test.tsx` harness, two `\x03` writes leave `onCancel` uncalled on both `main`
(707c5e5b) and `feat/resume-delete-session`. The list's catch-all
`else if (input && !key.meta && !key.tab)` (`setQuery(query + input)`) is the likely sink, but the
key Ink delivers was never traced.

**Why:** found while live-checking the Ctrl+D delete (2026-12-08). That change took Ctrl+D away from
the double-press close on purpose, so Esc is now the only key that closes the list. The plan and the
first hand-off wrongly said "Esc and Ctrl+C twice still close".

**How to apply:** don't claim Ctrl+C closes this list. To fix it, log `input`/`key` for `\x03` in
the list's `useInput`, then make Ctrl+C reach `app:interrupt` (or ignore it) instead of the search,
and pin it with a harness test that writes `\x03` twice.
