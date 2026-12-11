---
name: resume-delete-key-backspace-del
description: /resume deletes inactive sessions on Backspace/Del + Enter; Ctrl+D, Ctrl+X rejected (#395)
type: project
scope: /resume (sessions/ui SessionsScreen)
impact: functional
paths:
  - "src/sessions/ui/SessionsScreen.tsx"
  - "src/sessions/deleteSession.ts"
---

**Decision:** in the `/resume` and `claudin -r` list, Backspace or Del on a row asks
`Delete "<title>" for good?`. Only Enter confirms, so a second Backspace or Del never deletes.
- Only `inactive` rows can be deleted. Current, open-here and held-elsewhere rows get a notice.
- The deletion removes the session's whole footprint by id, transcript last.

**Why:**
- The user asked whether the keys follow Mac conventions. Backspace is the key a Mac labels
  "delete"; Del covers PC keyboards.
- Keeping Ctrl+D as the picker's double-press close (`useExitOnCtrlCD`) avoids overriding a shared
  hook and turning a quit habit into a delete.

**What changes for a teammate:** don't move the delete back to a Ctrl chord. In list mode, a new
key handled before the typing catch-all must not shadow Backspace or Del. In search mode, Backspace
and Del stay text editing.

**Rejected:**
- **Ctrl+D, which first shipped on the branch:** it took Ctrl+D away from the double-press close
  and needed an `onExitKey` override on the hook shared by 28 callers. It was reverted the same day.
- **Ctrl+X:** `ChordInterceptor` (`KeybindingProviderSetup.tsx`) resolves keys over every context
  with a registered handler, and `ctrl+x` is a Chat chord prefix, so the picker would likely never
  see it. This was inferred from the code, not tested live.
- **Inactive plus open-here rows:** an `open` session may still have background agents writing its
  transcript after a "B keep running" switch.

**Evidence:**
- PR #395 (`feat/resume-delete-session`), plan `.claudin/plans/curried-snuggling-blum.md`.
- Break-probe `scripts/migrations/probes/resumeDeleteSession.json` (15/15 red).
