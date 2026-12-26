---
name: claude-ai-migration-signs-out-claude-code
description: "Moving the claude.ai login to `accounts` signs out Claude Code and Claudin ≤1.2.9 (accepted, 2026-12-23)"
type: project
paths:
  - "src/providers/oauth/accountMigration.ts"
  - "src/platform/secureStorage/macOsKeychainHelpers.ts"
---

**Symptom:** once a build with #429 starts on the default config dir, every other
reader of the login says "Not logged in". Signing in again from Claudin 1.2.9 then wipes the whole
item (Codex, Kimi, MCP logins, plugin secrets), because its `installOAuthTokens` calls
`performLogout`. #426 fixed that on main, unreleased on 2026-12-23.

**Where:** `accountMigration.ts` moves `claudeAiOauth` into `accounts` (on main since #429,
merged 2026-12-23; v1.2.9 does not move it). On macOS the item is `Claude Code-credentials`, account `$USER`, and the official Claude
Code (2.1.332, read from its binary) builds the very same name and reads the `claudeAiOauth` slot.

**Repro:** seed a fake `security` on PATH with an old-format login, run
`CLAUDIN_HELP_CAPTURE=1 node dist/cli.mjs --help`: the slot is gone afterwards. That Claudin 1.2.9
stops seeing the login was seen four times that day; that Claude Code does too is inferred from its
code, not checked live.

**Status:** accepted, 2026-12-23, and stated in PR #429, merged that day and not yet released. `bun run build`, `bun test` and `verify:team-memory` no longer start the
CLI on the real config dir. `bun run dev` and a bare `node dist/cli.mjs` still do: set
`CLAUDIN_CONFIG_DIR` for them.

**Why not fixed:** the user chose to keep the design of [[one-account-one-profile]] over leaving the
first claude.ai account in the old slot (2026-12-23). A copy in both places is not an option either:
refresh tokens rotate. Whoever upgrades signs in again to Claude Code and to any older Claudin.
The design that avoids it was built in #428 (closed unmerged 2026-12-23, branch `feat/claude-accounts`
kept): the main login stays in the old slot and only further accounts go under a profile. It
conflicts with main in 16 files, so taking it up again means a new PR, best before the next release.
