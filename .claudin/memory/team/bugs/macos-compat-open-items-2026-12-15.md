---
name: macos-compat-open-items-2026-12-15
description: "Mac gaps left after fix/macos-compat: ctrl+e vs end-of-line, unsigned binaries, bash 3.2, ..."
type: project
paths:
  - "src/terminal/keybindings/defaultBindings.ts"
  - "src/platform/bash/ShellSnapshot.ts"
  - "src/terminal/ink/terminal.ts"
  - ".github/workflows/release-binaries.yml"
---

**Symptom:** Branch `fix/macos-compat` (2026-12-15) fixed three things for macOS: the ctrl+arrow pane keys (they now have ctrl+x chords), the Option and newline hints, and the Node floor in the setup docs. The items below are still open. They were found by reading the code against macOS defaults, and none was checked on a Mac.
1. `ctrl+e` opens /explorer (`defaultBindings.ts`, Chat), so the prompt has no end-of-line key on a Mac without an End key. Terminal.app keeps fn+→ for its own scrollback, and iTerm2's Natural Text Editing preset sends ctrl+e for ⌘→. This waits on the user's call.
2. The release builds darwin-arm64 and darwin-x64 on macos-15 with no codesign or notarization step. darwin-x64 is cross-compiled and never run in CI (`release-binaries.yml`, `matrix.cross`). A tarball downloaded in a browser is likely blocked by Gatekeeper (inference). npm installs are not quarantined.
3. This one needs both the bundled binary and `/bin/bash` 3.2 as the shell. The rg/find/grep wrapper functions test `$BASHPID`, which bash 3.2 lacks (it arrived in 4.0), so `exec` replaces the shell mid-command (`ShellSnapshot.ts`, `createArgv0ShellFunction`). zsh, the macOS default, is unaffected.
4. Extended key reporting is off unless `CLAUDIN_ENABLE_EXTENDED_KEYS=1` (`supportsExtendedKeys`). So every `ctrl+shift+…` and `cmd+…` binding is inert on Linux and macOS alike, including QUICK_SEARCH's global search and quick open (shipped, `build.ts`). Copy-on-select still copies.
5. In fullscreen, PgUp/PgDn are fn+↑/↓ on a Mac laptop. Terminal.app keeps them for its own scrollback unless Shift is held. The wheel works.
6. Added 2026-12-23, seen on a Mac: `loginCommand.e2e.test.ts` ("control: on a terminal it keeps waiting…") always fails there. It runs `script -qfec`, which is util-linux syntax; BSD `script` exits 1 with `illegal option -- f`.

**Where:** the file named in each item.

**Repro:** read-only; each item names its code.

**Status:** open, 2026-12-15.

**Why not fixed:** these fall outside the shortcut fixes the user asked for. Item 1 needs the user's decision and item 2 an Apple Developer account. The traps that were fixed are in `.claudin/rules/ink-tui.md` §15.
