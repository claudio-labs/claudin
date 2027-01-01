---
name: own-keychain-item
description: "macOS: Claudin's logins left Claude Code's Keychain item for `Claudin-credentials` (2027-01-01)"
type: project
scope: src/providers/oauth, src/platform/secureStorage
impact: functional
verified: 2027-01-01
paths:
  - "src/providers/oauth/keychainItem.ts"
  - "src/providers/oauth/accountMigration.ts"
  - "src/platform/secureStorage/macOsKeychain*.ts"
---

**Decision:** on macOS the logins are in an item of Claudin's own, `Claudin-credentials`. The first start takes them
out of `Claude Code-credentials` (`keychainItem.ts`), and no later one opens that item again.

**Why:** sharing it signed Claude Code out at every Claudin start, and Claudin went on with its login. On one Mac four
of five Claude Code sign-ins were gone after the next Claudin start (2026-12-25 to 12-31). The user took it for
`/harness` using Claude's settings, and approved this with its costs. It ends what was accepted on 2026-12-23,
[[claude-ai-migration-signs-out-claude-code]].

**What changes for a teammate:**
- An older Claudin on the same config dir is signed out once a newer one has started, and so are its open sessions.
- A new install on a Mac no longer starts on the Claude Code login, and `/provider migrate` does not copy it.
- MCP logins and plugin secrets were copied, because both programs write them under the same keys. A server that
  rotates refresh tokens can ask one of the two to sign in again, once.
- The Console key is still in the shared item `Claude Code`. Linux and Windows keep the old names: nothing is shared
  there.
- `security -w` prints an item as hex when any byte is outside ASCII. Read one through `keychainItemJson`.
- A suite that needs a Keychain calls `installFakeSecurity()`, which works on Linux too.

**Rejected:**
- Only leaving the claude.ai slot alone once `accounts` is there. It is one line, but `claudin auth logout` would still
  delete the Claude Code login, and both programs write the whole item back from a copy up to 30 s old.
- Leaving a copy of `accounts` behind for older sessions: refresh tokens rotate, so one of the two would die.
- An own item as the only sign that the move was done: signing out deletes it, and the next start would go back for the
  Claude Code login. So the sign is `ownKeychainItem` in the config.

**Evidence:** the built CLI of `main` and of the branch ran side by side on 2027-01-01 against a fake `security` and a
local API. On `main` the requests carried the Claude Code token. Nothing was tried on a real Keychain or account.
