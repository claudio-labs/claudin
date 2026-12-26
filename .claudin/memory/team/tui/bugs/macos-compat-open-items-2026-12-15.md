---
name: macos-compat-open-items-2026-12-15
description: "macOS gaps left open: ctrl+e is not end-of-line, unsigned binaries, extended keys off, fn+PgUp"
type: project
paths:
  - "src/terminal/keybindings/defaultBindings.ts"
  - "src/terminal/ink/terminal.ts"
  - ".github/workflows/release-binaries.yml"
---

**Symptom:** Branch `fix/macos-compat` (2026-12-15) fixed three things for macOS: the ctrl+arrow pane keys (they now have ctrl+x chords), the Option and newline hints, and the Node floor in the setup docs. The items below are still open. They were found by reading the code against macOS defaults, and none was checked on a Mac.
1. `ctrl+e` opens /explorer (`defaultBindings.ts`, Chat), so the prompt has no end-of-line key on a Mac without an End key. Terminal.app keeps fn+→ for its own scrollback, and iTerm2's Natural Text Editing preset sends ctrl+e for ⌘→. This waits on the user's call.
2. The release builds darwin-arm64 and darwin-x64 on macos-15 with no codesign or notarization step. darwin-x64 is cross-compiled and never run in CI (`release-binaries.yml`, `matrix.cross`). A tarball downloaded in a browser is likely blocked by Gatekeeper (inference). npm installs are not quarantined.
3. Extended key reporting is off unless `CLAUDIN_ENABLE_EXTENDED_KEYS=1` (`supportsExtendedKeys`). So every `ctrl+shift+…` and `cmd+…` binding is inert on Linux and macOS alike, including QUICK_SEARCH's global search and quick open (shipped, `build.ts`). Copy-on-select still copies.
4. In fullscreen, PgUp/PgDn are fn+↑/↓ on a Mac laptop. Terminal.app keeps them for its own scrollback unless Shift is held. The wheel works.

**Where:** the file named in each item.

**Repro:** read-only; each item names its code.

**Status:** open, 2026-12-15. Items 1 to 3 are still so in the code on 2026-12-25. The bash 3.2 item was fixed in #434 (v1.2.10), and what a Mac does to a local test run is [[mac-local-test-runs]].

**Why not fixed:** these fall outside the shortcut fixes the user asked for. Item 1 needs the user's decision and item 2 an Apple Developer account. The traps that were fixed are in `.claudin/rules/ink-tui.md` §15.
