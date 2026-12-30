---
name: version-shown-as-99-0-0
description: "/help, /feedback and the statusline show v99.0.0: they read MACRO.VERSION; open 12-30"
type: project
paths:
  - "src/platform/help/HelpV2.tsx"
  - "src/platform/Feedback.tsx"
  - "src/platform/status/StatusLine.tsx"
  - "src/platform/install/installer.ts"
---

**Symptom:** the title of `/help`, the `/feedback` dialog, the `Version:` line of the GitHub issue it drafts, and the
`version` a status line command receives all say `99.0.0`. A bug report filed that way does not name the release.

**Where:** they read `MACRO.VERSION`, which the build pins to `99.0.0` to pass first-party minimum-version checks. The
real one is `MACRO.DISPLAY_VERSION` (`build-system.md`). The same constant is read where nothing shows it:
- `installer.ts` compares against it, so a `maxVersion` always counts as reached and "already on this version" never
  matches;
- `Config.tsx` saves it as `minimumVersion` when a channel downgrade is declined, `interactiveHelpers.tsx` as
  `lastOnboardingVersion`, and `releaseNotes.ts` takes it as the current version by default.

`claude_code_version` in the SDK init message and the first-party User-Agent keep the pinned number on purpose.

**Repro:** none run. Read in the code on 2026-10-30 and again on 2026-12-30.

**Status:** open, 2026-12-30.

**Why not fixed:** a follow-up of the 10-30 census that nobody took. Look at each reader on its own: some want the
pinned number.
